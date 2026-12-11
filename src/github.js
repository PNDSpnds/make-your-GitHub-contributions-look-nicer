'use strict';
/**
 * GitHub 客户端：只用 Git Data API（blobs / trees / commits / refs），
 * 好处是能把 author.date 精确设成过去某天某分，且不需要在本机装 git。
 */
const { request, isoWithOffset } = require('./util');

const API = 'https://api.github.com';

class GitHub {
  constructor(store, logger, opts = {}) {
    this.store = store;
    this.logger = logger;
    this.apiBase = (opts.apiBase || process.env.POEM_GH_API || API).replace(/\/+$/, '');
    this.repo = store.cfg.github.repo;
    this._repoInfo = null;
  }

  get token() {
    return this.store.getSecret('ghToken');
  }

  get proxy() {
    return this.store.cfg.network.proxy;
  }

  async api(pathname, { method = 'GET', body, accept } = {}) {
    const url = `${this.apiBase}${pathname}`;
    const headers = {
      Accept: accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'PoemCommit/1.0'
    };
    const token = this.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await request({
      url,
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      proxy: this.proxy,
      timeoutMs: 30000
    });
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch (_) {
      json = null;
    }
    return { status: res.status, json, text: res.text, headers: res.headers };
  }

  fail(op, r) {
    const msg = (r.json && r.json.message) || String(r.text || '').slice(0, 200) || '未知错误';
    if (r.status === 401) return new Error(`GitHub 认证失败（令牌无效或已过期）：${msg}`);
    if (r.status === 403) return new Error(`GitHub 拒绝访问（可能是权限不足或触发限流）：${msg}`);
    if (r.status === 404) return new Error(`GitHub 资源不存在（仓库/分支/文件路径不对，或令牌无该仓库权限）：${msg}`);
    return new Error(`GitHub ${op} 失败：HTTP ${r.status} ${msg}`);
  }

  async repoInfo(refresh = false) {
    if (this._repoInfo && !refresh) return this._repoInfo;
    const r = await this.api(`/repos/${this.repo}`);
    if (r.status !== 200) throw this.fail('读取仓库信息', r);
    this._repoInfo = r.json;
    return this._repoInfo;
  }

  /** 连接测试：返回能否写入、默认分支等 */
  async test() {
    const out = { ok: false, steps: [] };
    try {
      const me = await this.api('/user');
      if (me.status === 200 && me.json) {
        out.login = me.json.login;
        out.steps.push(`令牌有效：${out.login}`);
      } else {
        out.steps.push(`读取用户信息失败：HTTP ${me.status}`);
      }
      const info = await this.repoInfo(true);
      out.defaultBranch = info.default_branch;
      out.private = Boolean(info.private);
      out.canWrite = Boolean(info.permissions && info.permissions.push);
      out.steps.push(`仓库可访问：${this.repo}（默认分支 ${info.default_branch}${out.private ? '，私有' : '，公开'}）`);
      out.steps.push(out.canWrite ? '具备写入权限' : '⚠ 令牌对该仓库没有写入权限');
      const branch = this.store.cfg.github.branch || info.default_branch;
      const ref = await this.api(`/repos/${this.repo}/git/ref/heads/${encodeURIComponent(branch)}`);
      if (ref.status === 200) {
        out.headSha = ref.json.object.sha;
        out.steps.push(`分支 ${branch} 存在，最新提交 ${out.headSha.slice(0, 7)}`);
      } else if (ref.status === 404 || ref.status === 409) {
        out.emptyRepo = true;
        out.steps.push('⚠ 分支还是空的（仓库刚建），第一次提交时会自动初始化');
      }
      out.ok = Boolean(out.login && out.canWrite);
      return out;
    } catch (e) {
      out.steps.push(e.message);
      return out;
    }
  }

  async branch() {
    const info = await this.repoInfo();
    return this.store.cfg.github.branch || info.default_branch;
  }

  async headRef(branch) {
    const r = await this.api(`/repos/${this.repo}/git/ref/heads/${encodeURIComponent(branch)}`);
    if (r.status === 200) return r.json.object.sha;
    if (r.status === 404 || r.status === 409) return null;
    throw this.fail('读取分支', r);
  }

  async readFile(path, branch) {
    const r = await this.api(`/repos/${this.repo}/contents/${encodeURI(path)}?ref=${encodeURIComponent(branch)}`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw this.fail('读取文件', r);
    const j = r.json;
    if (Array.isArray(j)) return null;
    const b64 = String(j.content || '').replace(/\n/g, '');
    if (!b64) return null;
    return Buffer.from(b64, 'base64').toString('utf8');
  }

  /** 用 Contents API 写文件：空仓库的第一次提交只能走这条路 */
  async putContents({ path, content, message, date, branch }) {
    const author = {
      name: this.store.cfg.github.authorName || this.store.cfg.github.authorEmail || 'poem',
      email: this.store.cfg.github.authorEmail,
      date: isoWithOffset(date)
    };
    const r = await this.api(`/repos/${this.repo}/contents/${encodeURI(path)}`, {
      method: 'PUT',
      body: {
        message,
        content: Buffer.from(content, 'utf8').toString('base64'),
        branch,
        author,
        committer: author
      }
    });
    if (r.status !== 200 && r.status !== 201) throw this.fail('写入文件', r);
    return r.json;
  }

  async createBlob(content) {
    const r = await this.api(`/repos/${this.repo}/git/blobs`, {
      method: 'POST',
      body: { content, encoding: 'utf-8' }
    });
    if (r.status !== 201) throw this.fail('创建 blob', r);
    return r.json.sha;
  }

  async createTree(baseTree, path, sha) {
    const body = {
      tree: [{ path, mode: '100644', type: 'blob', sha }]
    };
    if (baseTree) body.base_tree = baseTree;
    const r = await this.api(`/repos/${this.repo}/git/trees`, { method: 'POST', body });
    if (r.status !== 201) throw this.fail('创建 tree', r);
    return r.json.sha;
  }

  async createCommit({ message, tree, parents, date }) {
    const author = {
      name: this.store.cfg.github.authorName || this.store.cfg.github.authorEmail || 'poem',
      email: this.store.cfg.github.authorEmail,
      date: isoWithOffset(date)
    };
    const r = await this.api(`/repos/${this.repo}/git/commits`, {
      method: 'POST',
      body: { message, tree, parents: parents || [], author, committer: author }
    });
    if (r.status !== 201) throw this.fail('创建提交', r);
    return r.json;
  }

  async updateRef(branch, sha) {
    const r = await this.api(`/repos/${this.repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      body: { sha, force: false }
    });
    if (r.status !== 200) throw this.fail('更新分支', r);
    return r.json;
  }

  async createRef(branch, sha) {
    const r = await this.api(`/repos/${this.repo}/git/refs`, {
      method: 'POST',
      body: { ref: `refs/heads/${branch}`, sha }
    });
    if (r.status !== 201) throw this.fail('创建分支', r);
    return r.json;
  }

  /**
   * 带日期地写一个文件（核心操作）
   * @returns {{sha:string, path:string, url:string, created:boolean}}
   */
  async commitFile({ path, content, message, date }) {
    const branch = await this.branch();
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const headSha = await this.headRef(branch);
      let baseTree = null;
      let parents = [];
      if (headSha) {
        const c = await this.api(`/repos/${this.repo}/git/commits/${headSha}`);
        if (c.status !== 200) throw this.fail('读取父提交', c);
        baseTree = c.json.tree.sha;
        parents = [headSha];
      }
      if (!headSha) {
        // 空仓库（或分支还不存在）：GitHub 的 Git Data API 一律 409「Git Repository is empty」，
        // 第一次提交必须走 Contents API，它会顺手把默认分支建出来。
        const r = await this.putContents({ path, content, message, date, branch });
        return {
          sha: r.commit.sha,
          path,
          url: `https://github.com/${this.repo}/commit/${r.commit.sha}`,
          created: true
        };
      }
      const blobSha = await this.createBlob(content);
      const treeSha = await this.createTree(baseTree, path, blobSha);
      const commit = await this.createCommit({ message, tree: treeSha, parents, date });
      try {
        if (headSha) await this.updateRef(branch, commit.sha);
        else await this.createRef(branch, commit.sha);
        return { sha: commit.sha, path, url: `https://github.com/${this.repo}/commit/${commit.sha}`, created: !headSha };
      } catch (e) {
        lastErr = e;
        // 并发/分支已存在等情况：稍等再试
        this.logger.warn(`推送第 ${attempt + 1} 次失败（${e.message}），准备重试`);
        await new Promise((r) => setTimeout(r, 800 + attempt * 1200));
      }
    }
    throw lastErr || new Error('推送失败');
  }
}

module.exports = { GitHub, API };
