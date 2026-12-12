import {
  buildLogoutCookieHeader,
  buildSessionCookieHeader,
  createSessionToken,
  isAuthenticated,
  verifyPassword,
} from './auth';
import { evaluateArtifacts } from './filters';
import { resolveDownloadLocation, runSync } from './github';
import { clearCache, loadCache, loadSettings, saveSettings } from './store';
import type { AppSettings, Env } from './types';

function jsonResponse(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers });
}

function errorHtmlResponse(title: string, message: string, status: number): Response {
  const escapedTitle = title.replace(/[<>&"]/g, '');
  const escapedMsg = message.replace(/[<>&"]/g, '');
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="/favicon.ico" sizes="any"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><title>${escapedTitle}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f8f8f6;color:#18181b;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}
.box{background:#fff;border:1px solid #e6e6e2;border-radius:12px;padding:28px 32px;max-width:440px;box-shadow:0 2px 12px rgba(0,0,0,.04)}
h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#52525b;margin:0 0 18px;line-height:1.6}
a{display:inline-block;padding:8px 14px;border-radius:8px;background:#18181b;color:#fff;text-decoration:none;font-size:13px}</style></head>
<body><div class="box"><h1>${escapedTitle}</h1><p>${escapedMsg}</p><a href="/">返回产物列表</a></div></body></html>`,
    {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    }
  );
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  const { pathname } = url;
  const method = request.method.toUpperCase();

  // ---- Auth Endpoints (不需要已登录) ----
  if (pathname === '/api/auth/me' && method === 'GET') {
    const configured = Boolean(env.APP_PASSWORD);
    const authenticated = configured ? await isAuthenticated(request, env) : false;
    return jsonResponse({
      authenticated,
      passwordConfigured: configured,
      githubConfigured: Boolean(env.GITHUB_TOKEN),
    });
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    if (!env.APP_PASSWORD) {
      return jsonResponse(
        { error: '服务端尚未配置 APP_PASSWORD Secret，请先运行 wrangler secret put APP_PASSWORD' },
        503
      );
    }
    let body: { password?: string } = {};
    try {
      body = (await request.json()) as { password?: string };
    } catch {
      return jsonResponse({ error: '请求体必须为 JSON' }, 400);
    }

    const ok = await verifyPassword(body.password ?? '', env.APP_PASSWORD);
    if (!ok) {
      return jsonResponse({ error: '密码错误' }, 401);
    }

    const token = await createSessionToken(env);
    return jsonResponse(
      { ok: true },
      200,
      { 'Set-Cookie': buildSessionCookieHeader(token, request.url) }
    );
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    return jsonResponse(
      { ok: true },
      200,
      { 'Set-Cookie': buildLogoutCookieHeader(request.url) }
    );
  }

  // ---- 以下接口均需要已登录会话 ----
  const authed = await isAuthenticated(request, env);
  if (!authed) {
    if (pathname === '/api/download') {
      return errorHtmlResponse('请先登录', '你的登录会话已过期或未登录，请返回首页输入访问密码。', 401);
    }
    return jsonResponse({ error: '未登录或会话已过期' }, 401);
  }

  // ---- 获取缓存产物列表 + 过滤结果 ----
  if (pathname === '/api/artifacts' && method === 'GET') {
    const [settings, cache] = await Promise.all([loadSettings(env), loadCache(env)]);
    const evaluated = evaluateArtifacts(cache.items, settings.filter);
    const repos = Object.values(cache.repos).sort(
      (a, b) => Date.parse(b.pushedAt) - Date.parse(a.pushedAt)
    );

    const visibleCount = evaluated.filter((item) => !item.ignored).length;
    const ignoredCount = evaluated.length - visibleCount;

    return jsonResponse({
      items: evaluated,
      repos,
      meta: cache.meta,
      updatedAt: cache.updatedAt,
      stats: {
        total: evaluated.length,
        visible: visibleCount,
        ignored: ignoredCount,
      },
      settings,
    });
  }

  // ---- 手动同步 / 分批补扫 ----
  if (pathname === '/api/sync' && method === 'POST') {
    let body: { mode?: 'manual' | 'batch'; offset?: number; limit?: number } = {};
    try {
      const text = await request.text();
      if (text) body = JSON.parse(text) as typeof body;
    } catch {
      return jsonResponse({ error: '无效的 JSON 参数' }, 400);
    }

    try {
      const mode = body.mode === 'batch' ? 'batch' : 'manual';
      const result = await runSync(env, {
        mode,
        offset: body.offset ?? 0,
        limit: body.limit,
      });
      return jsonResponse({
        ok: true,
        syncedRepoCount: result.syncedRepoCount,
        syncedRepos: result.syncedRepos,
        fetchedItemCount: result.fetchedItemCount,
        hasMoreRepos: result.hasMoreRepos,
        nextOffset: result.nextOffset,
        meta: result.cache.meta,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse({ error: message }, 502);
    }
  }

  // ---- 读取 / 更新设置 ----
  if (pathname === '/api/settings' && method === 'GET') {
    const settings = await loadSettings(env);
    return jsonResponse({ settings });
  }

  if (pathname === '/api/settings' && method === 'PUT') {
    let body: Partial<AppSettings>;
    try {
      body = (await request.json()) as Partial<AppSettings>;
    } catch {
      return jsonResponse({ error: '无效的 JSON 参数' }, 400);
    }

    const settings = await saveSettings(env, body);
    return jsonResponse({ ok: true, settings });
  }

  // ---- 清空缓存 ----
  if (pathname === '/api/cache' && method === 'DELETE') {
    await clearCache(env);
    return jsonResponse({ ok: true });
  }

  // ---- 302 预签名直链下载 ----
  if (pathname === '/api/download' && method === 'GET') {
    const kind = url.searchParams.get('kind') ?? '';
    const owner = url.searchParams.get('owner') ?? '';
    const repo = url.searchParams.get('repo') ?? '';
    const artifactId = url.searchParams.get('artifactId') ?? undefined;
    const releaseId = url.searchParams.get('releaseId') ?? undefined;
    const assetName = url.searchParams.get('assetName') ?? undefined;

    const resolved = await resolveDownloadLocation(env, {
      kind,
      owner,
      repo,
      artifactId,
      releaseId,
      assetName,
    });

    if (!resolved.ok) {
      return errorHtmlResponse('无法下载该产物', resolved.error, resolved.status);
    }

    return Response.redirect(resolved.location, 302);
  }

  return jsonResponse({ error: 'API 路由不存在' }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, url);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runSync(env, { mode: 'cron' }).catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[scheduled sync failed]', message);
        try {
          const cache = await loadCache(env);
          cache.meta.lastError = message;
          await env.ARTIFACT_KV.put('cache:v1', JSON.stringify(cache));
        } catch {
          // ignore secondary KV error
        }
      })
    );
  },
} satisfies ExportedHandler<Env>;
