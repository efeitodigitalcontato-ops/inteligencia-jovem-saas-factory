// Cloudflare Worker for geradorninja.com.br (inteligencia-jovem-saas-factory)
// Serves static assets via env.ASSETS and implements core Supabase-backed /api/* routes
// using strict RLS with the authenticated user's JWT (no service_role key required).

const DEFAULT_NETWORK_BLOGS = [
  { domain: 'etecsr.com.br', theme: 'Decoração & Casa', addedBy: 'randersoncontato@gmail.com', addedAt: '2026-07-01T00:00:00.000Z' },
  { domain: 'entecsolar.com.br', theme: 'Energia & Solar', addedBy: 'randersoncontato@gmail.com', addedAt: '2026-07-01T00:00:00.000Z' },
  { domain: 'estarsaudemental.com.br', theme: 'Saúde & Bem Estar', addedBy: 'randersoncontato@gmail.com', addedAt: '2026-07-01T00:00:00.000Z' },
  { domain: 'colinadepedra.com.br', theme: 'Decoração & Casa', addedBy: 'randersoncontato@gmail.com', addedAt: '2026-07-01T00:00:00.000Z' },
  { domain: 'edicoesdejaneiro.com.br', theme: 'Geral', addedBy: 'randersoncontato@gmail.com', addedAt: '2026-07-01T00:00:00.000Z' },
  { domain: 'dosertao.com.br', theme: 'Geral', addedBy: 'randersoncontato@gmail.com', addedAt: '2026-07-01T00:00:00.000Z' },
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey',
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function encodeToken(token) {
  if (!token || typeof token !== 'string') return '';
  if (token.startsWith('rev:') || token.startsWith('enc:')) return token;
  const reversed = token.split('').reverse().join('');
  const bytes = new TextEncoder().encode(reversed);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return 'rev:' + btoa(binary);
}

function decodeToken(token) {
  if (!token || typeof token !== 'string') return '';
  try {
    if (token.startsWith('rev:')) {
      const binary = atob(token.substring(4));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const decoded = new TextDecoder().decode(bytes);
      return decoded.split('').reverse().join('');
    }
    if (token.startsWith('enc:')) {
      const binary = atob(token.substring(4));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    }
    return token;
  } catch {
    return token;
  }
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function getBearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  return token && token !== 'null' && token !== 'undefined' ? token : null;
}

function supabaseHeaders(env, userToken = null, extra = {}) {
  const headers = {
    apikey: env.SUPABASE_ANON_KEY,
    'Content-Type': 'application/json',
    ...extra,
  };
  if (userToken) {
    headers.Authorization = `Bearer ${userToken}`;
  }
  return headers;
}

async function getAuthenticatedUser(request, env) {
  const token = getBearerToken(request);
  if (!token) return { error: 'Token de autenticação ausente ou inválido.', status: 401 };

  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    method: 'GET',
    headers: supabaseHeaders(env, token),
  });
  if (!res.ok) {
    return { error: 'Sessão inválida ou expirada.', status: 401 };
  }
  const user = await res.json();
  if (!user || !user.id) {
    return { error: 'Sessão inválida ou expirada.', status: 401 };
  }
  return { user, token };
}

async function fetchUserProfileAndSites(env, userId, token) {
  const [profRes, sitesRes] = await Promise.all([
    fetch(`${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=*`, {
      method: 'GET',
      headers: supabaseHeaders(env, token),
    }),
    fetch(`${env.SUPABASE_URL}/rest/v1/sites?user_id=eq.${encodeURIComponent(userId)}&select=*`, {
      method: 'GET',
      headers: supabaseHeaders(env, token),
    }),
  ]);

  let profile = null;
  if (profRes.ok) {
    const rows = await profRes.json();
    if (Array.isArray(rows) && rows.length > 0) profile = rows[0];
  }

  let dbSites = [];
  if (sitesRes.ok) {
    const rows = await sitesRes.json();
    if (Array.isArray(rows)) dbSites = rows;
  }

  const sites = dbSites.map((s) => ({
    repoName: s.repo_name,
    theme: s.theme || '',
    customDomain: s.custom_domain || '',
    deployUrl: s.deploy_url || '',
  }));

  return { profile, sites };
}

function formatUserPayload(profile, sites, fallbackEmail = '') {
  const githubToken = decodeToken((profile && profile.github_token) || '');
  const vercelToken = decodeToken((profile && profile.vercel_token) || '');
  const geminiApiKey = decodeToken((profile && profile.gemini_api_key) || '');
  return {
    name: (profile && profile.name) || fallbackEmail.split('@')[0] || 'Usuário',
    email: (profile && profile.email) || fallbackEmail,
    sites,
    githubToken,
    vercelToken,
    vercelTeamId: (profile && profile.vercel_team_id) || '',
    geminiApiKey,
    twoFactorEnabled: !!(profile && profile.two_factor_enabled),
    onboardingComplete: !!(profile && profile.onboarding_complete),
  };
}

function logEvent(level, event, details = {}) {
  console.log(JSON.stringify({ level, event, timestamp: new Date().toISOString(), ...details }));
}

const DEFAULT_GITHUB_OWNER = 'efeitodigitalcontato-ops';

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function utf8ToBase64(str) {
  return bytesToBase64(new TextEncoder().encode(str));
}

function slugifyTitle(title) {
  let slug = String(title || 'artigo')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
  if (slug.length > 80) slug = slug.substring(0, 80).replace(/-$/, '');
  return slug || `artigo-${Date.now()}`;
}

function isValidGithubToken(token) {
  if (!token || typeof token !== 'string') return false;
  const clean = token.trim();
  return clean.startsWith('ghp_') || clean.startsWith('github_pat_');
}

function getValidGeminiKey(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let decoded = decodeToken(raw.trim());
  if (decoded.includes('|||')) decoded = decoded.split('|||')[0];
  decoded = decoded.trim();
  if (!decoded || decoded === 'null' || decoded === 'undefined' || decoded.toUpperCase() === 'TEST_API_KEY') {
    return null;
  }
  return decoded;
}

function githubHeaders(token, hasJsonBody = false) {
  const headers = {
    'User-Agent': 'geradorninja-worker',
    Accept: 'application/vnd.github+json',
  };
  if (token) {
    headers.Authorization = token.startsWith('github_pat_') ? `Bearer ${token}` : `token ${token}`;
  }
  if (hasJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

async function resolveGithubOwnerAndRepo(repoName, token) {
  const raw = String(repoName || '').trim();
  if (raw.includes('/')) {
    const [owner, repo] = raw.split('/');
    return { owner: owner.trim(), repo: repo.trim(), ownerRepo: `${owner.trim()}/${repo.trim()}` };
  }
  let owner = DEFAULT_GITHUB_OWNER;
  if (isValidGithubToken(token)) {
    try {
      const uRes = await fetch('https://api.github.com/user', {
        headers: githubHeaders(token),
      });
      if (uRes.ok) {
        const uData = await uRes.json();
        if (uData && uData.login) owner = uData.login;
      }
    } catch {
      // Fall back to default owner
    }
  }
  return { owner, repo: raw, ownerRepo: `${owner}/${raw}` };
}

async function githubPutFile({ ownerRepo, path, contentBase64, message, token, branch = 'main' }) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${ownerRepo}/contents/${encodedPath}`;
  let sha = null;

  try {
    const checkRes = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, {
      headers: githubHeaders(token),
    });
    if (checkRes.ok) {
      const existing = await checkRes.json();
      if (existing && existing.sha) sha = existing.sha;
    }
  } catch {
    // Proceed without sha
  }

  const body = { message, content: contentBase64, branch };
  if (sha) body.sha = sha;

  const putRes = await fetch(url, {
    method: 'PUT',
    headers: githubHeaders(token, true),
    body: JSON.stringify(body),
  });

  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => '');
    return { ok: false, status: putRes.status, error: errText.slice(0, 300) };
  }
  return { ok: true, status: putRes.status };
}

function parseColabArticleResponse(text, title) {
  let markdownContent = null;
  let postSlug = null;

  // 1. Primary: SSE done_article via regex
  const match = text.match(/data:\s*(\{"type"\s*:\s*"done_article"[\s\S]*?\})/);
  if (match && match[1]) {
    try {
      const data = JSON.parse(match[1]);
      if (data.markdown) {
        markdownContent = data.markdown;
        postSlug = data.slug || slugifyTitle(title);
      }
    } catch {
      // Fall through to line parser
    }
  }

  // 2. Fallback: line-by-line SSE parser
  if (!markdownContent) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      try {
        const data = JSON.parse(line.substring(6));
        if (data.type === 'done_article' && data.markdown) {
          markdownContent = data.markdown;
          postSlug = data.slug || slugifyTitle(title);
          break;
        }
      } catch {
        // Skip malformed chunk
      }
    }
  }

  // 3. Fallback: raw markdown response
  if (!markdownContent && !text.includes('data: {"type":') && (text.includes('title:') || text.includes('##'))) {
    markdownContent = text;
    postSlug = slugifyTitle(title);
  }

  // 4. Fallback: reconstruct from streamed token events
  if (!markdownContent) {
    const tokenRegex = /data:\s*(\{"type"\s*:\s*"token"[\s\S]*?\})(?=\s*data:|\s*$)/g;
    let reconstructed = '';
    let matchToken;
    while ((matchToken = tokenRegex.exec(text)) !== null) {
      try {
        const data = JSON.parse(matchToken[1]);
        if (data.token) reconstructed += data.token;
      } catch {
        // Skip malformed token
      }
    }
    if (reconstructed.length > 100) {
      markdownContent = reconstructed;
      postSlug = slugifyTitle(title);
    }
  }

  return { markdownContent, postSlug };
}

function sanitizePostMarkdown(markdownContent, title, affiliateLink) {
  let cleaned = markdownContent;
  if (affiliateLink) {
    cleaned = cleaned.replace(/https?:\/\/amazon\.to[^\s)"]*/g, affiliateLink);
    cleaned = cleaned.replace(/https?:\/\/shopee\.com[^\s)"]*/g, affiliateLink);
  }
  cleaned = cleaned.trim();
  if (/^```markdown/i.test(cleaned)) cleaned = cleaned.replace(/^```markdown\s*/i, '');
  if (cleaned.startsWith('```')) cleaned = cleaned.replace(/^```\s*/, '');
  if (cleaned.endsWith('```')) cleaned = cleaned.replace(/\s*```$/, '');

  if (!cleaned.startsWith('---')) {
    const today = new Date().toISOString().split('T')[0];
    const safeTitle = String(title || 'Artigo').replace(/"/g, '');
    const safeDesc = `Guia completo e análise sobre ${safeTitle}. Artigo exclusivo da Redação Gerador Ninja.`;
    cleaned = `---\ntitle: "${safeTitle}"\ndescription: "${safeDesc}"\npubDate: ${today}\nheroImage: "/recommended-comfort.jpg"\nauthor: "Redação Gerador Ninja"\ncategory: "Dicas"\n---\n\n${cleaned}`;
  }
  return cleaned;
}

async function generateSeoTitles(cleanRepoName, volume, geminiKey) {
  const subject = cleanRepoName.replace(/^afiliados-blog-/, '').replace(/-/g, ' ');
  if (geminiKey) {
    try {
      const prompt = `Você é um especialista em SEO avançado. Gere uma lista de exatamente ${volume} títulos de postagem de blog extremamente originais, criativos e otimizados para cliques (CTR) e SEO sobre o assunto/nicho: "${subject}". Retorne apenas uma lista com os títulos separados por quebra de linha, sem números ou comentários.`;
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );
      if (res.ok) {
        const data = await res.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const titles = rawText
          .split('\n')
          .map((t) => t.trim().replace(/^\d+[\.\)]\s*/, ''))
          .filter((t) => t.length > 5);
        if (titles.length > 0) return titles.slice(0, volume);
      }
    } catch (err) {
      logEvent('warn', 'gemini_titles_failed', { message: err instanceof Error ? err.message : String(err) });
    }
  }
  const fallback = [];
  for (let i = 1; i <= volume; i++) {
    fallback.push(`Melhores dicas sobre ${subject} parte ${i}`);
  }
  return fallback;
}

async function runMultiGeneratorJob({ env, repoName, tunnelUrl, volume, affiliateLink, gToken, ghUser, ownerRepo, geminiKey }) {
  const cleanRepoName = repoName.includes('/') ? repoName.split('/')[1] : repoName;
  const colabBase = tunnelUrl.replace(/\/+$/, '');
  logEvent('info', 'multi_generator_started', { ownerRepo, volume });

  const titles = await generateSeoTitles(cleanRepoName, volume, geminiKey);
  let saved = 0;
  let failed = 0;

  for (let i = 0; i < titles.length; i++) {
    const title = titles[i];
    try {
      const colabRes = await fetch(`${colabBase}/gerar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          titulo: title,
          repo: cleanRepoName,
          gh_token: gToken,
          gh_user: ghUser,
          gh_email: 'efeitodigitalcontato@gmail.com',
        }),
      });

      if (!colabRes.ok) {
        failed++;
        logEvent('warn', 'multi_generator_colab_error', { ownerRepo, index: i + 1, status: colabRes.status });
        continue;
      }

      const text = await colabRes.text();
      const { markdownContent, postSlug } = parseColabArticleResponse(text, title);
      if (!markdownContent || !postSlug) {
        failed++;
        logEvent('warn', 'multi_generator_parse_empty', { ownerRepo, index: i + 1, title });
        continue;
      }

      const finalMd = sanitizePostMarkdown(markdownContent, title, affiliateLink);
      const putResult = await githubPutFile({
        ownerRepo,
        path: `src/content/blog/${postSlug}.md`,
        contentBase64: utf8ToBase64(finalMd),
        message: `Add post: ${title}`,
        token: gToken,
      });

      if (putResult.ok) {
        saved++;
        logEvent('info', 'multi_generator_post_saved', { ownerRepo, index: i + 1, slug: postSlug });
      } else {
        failed++;
        logEvent('error', 'multi_generator_github_error', { ownerRepo, index: i + 1, status: putResult.status });
      }
    } catch (err) {
      failed++;
      logEvent('error', 'multi_generator_post_exception', {
        ownerRepo,
        index: i + 1,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  logEvent('info', 'multi_generator_finished', { ownerRepo, requested: titles.length, saved, failed });
}

async function resolveUserCredentialsFromJwt(request, env) {
  const bearer = getBearerToken(request);
  if (!bearer) return { githubToken: null, geminiKey: null, user: null };
  try {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return { githubToken: null, geminiKey: null, user: null };
    const { profile } = await fetchUserProfileAndSites(env, auth.user.id, auth.token);
    const decodedGh = decodeToken((profile && profile.github_token) || '');
    return {
      githubToken: isValidGithubToken(decodedGh) ? decodedGh.trim() : null,
      geminiKey: getValidGeminiKey((profile && profile.gemini_api_key) || ''),
      user: auth.user,
    };
  } catch {
    return { githubToken: null, geminiKey: null, user: null };
  }
}

function extractApexDomain(hostname) {
  const parts = hostname.toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  const multiPartTlds = new Set(['com.br', 'org.br', 'net.br', 'edu.br', 'gov.br', 'mil.br', 'art.br', 'blog.br', 'co.uk', 'org.uk', 'com.au']);
  if (multiPartTlds.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

async function resolveOrCreateCloudflareZone(hostname, accountId, cfToken) {
  const parts = hostname.split('.');
  for (let i = 0; i <= parts.length - 2; i++) {
    const candidate = parts.slice(i).join('.');
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(candidate)}&account.id=${encodeURIComponent(accountId)}`,
      { headers: { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' } }
    );
    if (!res.ok) continue;
    const data = await res.json().catch(() => null);
    if (data && data.success && Array.isArray(data.result) && data.result.length > 0) {
      const z = data.result[0];
      return {
        id: z.id,
        name: z.name,
        status: z.status,
        nameServers: z.name_servers || [],
        created: false,
      };
    }
  }

  // Zone does not exist yet: create it automatically in Cloudflare
  const apexDomain = extractApexDomain(hostname);
  const createRes = await fetch('https://api.cloudflare.com/client/v4/zones', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: apexDomain,
      account: { id: accountId },
      type: 'full',
    }),
  });
  const createData = await createRes.json().catch(() => ({}));
  if (!createRes.ok || !createData.success || !createData.result) {
    const msg =
      (Array.isArray(createData.errors) && createData.errors[0] && createData.errors[0].message) ||
      `Não foi possível criar a zona ${apexDomain} na Cloudflare.`;
    return { error: msg, httpStatus: createRes.status };
  }

  const z = createData.result;
  return {
    id: z.id,
    name: z.name,
    status: z.status,
    nameServers: z.name_servers || [],
    created: true,
  };
}

async function upsertUserSiteInSupabase(env, userId, token, { repoName, customDomain, deployUrl, theme }) {
  const existingRes = await fetch(
    `${env.SUPABASE_URL}/rest/v1/sites?user_id=eq.${encodeURIComponent(userId)}&repo_name=eq.${encodeURIComponent(repoName)}&select=id`,
    { method: 'GET', headers: supabaseHeaders(env, token) }
  );
  const existing = existingRes.ok ? await existingRes.json() : [];
  const payload = {
    custom_domain: customDomain,
    deploy_url: deployUrl,
  };
  if (theme) payload.theme = theme;

  if (Array.isArray(existing) && existing.length > 0) {
    await fetch(`${env.SUPABASE_URL}/rest/v1/sites?id=eq.${encodeURIComponent(existing[0].id)}`, {
      method: 'PATCH',
      headers: supabaseHeaders(env, token),
      body: JSON.stringify(payload),
    });
  } else {
    await fetch(`${env.SUPABASE_URL}/rest/v1/sites`, {
      method: 'POST',
      headers: supabaseHeaders(env, token),
      body: JSON.stringify({
        user_id: userId,
        repo_name: repoName,
        theme: theme || repoName,
        custom_domain: customDomain,
        deploy_url: deployUrl,
      }),
    });
  }

  const { sites } = await fetchUserProfileAndSites(env, userId, token);
  return sites;
}

function parseFrontmatter(content) {
  const meta = {};
  const match = String(content || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return meta;
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return meta;
}

function generateFallbackStarterPost(theme, description) {
  const safeTheme = String(theme || 'Guia').replace(/"/g, '');
  const title = `Guia Completo sobre ${safeTheme}: Como Escolher o Melhor para Você`;
  const desc = (description || `Tudo o que você precisa saber para escolher os melhores produtos e serviços relacionados a ${safeTheme}.`).slice(0, 155);
  const date = new Date().toISOString().split('T')[0];
  return `---
title: ${JSON.stringify(title)}
description: ${JSON.stringify(desc)}
pubDate: ${date}
heroImage: "/recommended-comfort.jpg"
category: "Dicas"
author: "Redação Gerador Ninja"
---

## Como começar a escolher os melhores itens sobre ${safeTheme}

Se você está buscando informações completas e análises detalhadas sobre **${safeTheme}**, chegou ao lugar certo. Neste guia, reunimos os principais critérios para comparar custo-benefício, durabilidade e avaliações reais antes da compra.

### 1. Defina suas principais necessidades
Avalie a frequência de uso, o espaço disponível e o nível de desempenho que você precisa no dia a dia.

### 2. Compare custo-benefício e garantia
Produtos com boa assistência técnica e garantia clara costumam entregar um retorno muito melhor no médio prazo.
`;
}

async function generateStarterPost(theme, description, geminiKey) {
  if (!geminiKey) return generateFallbackStarterPost(theme, description);
  try {
    const today = new Date().toISOString().split('T')[0];
    const prompt = `Escreva um artigo de blog completo em português do Brasil sobre "${theme}" (${description || theme}) em formato Markdown com frontmatter YAML válido para Astro contendo: title, description, pubDate: ${today}, heroImage: "/recommended-comfort.jpg", category: "Guias", author: "Redação Gerador Ninja". Não envolva em blocos \`\`\`markdown.`;
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      }
    );
    if (res.ok) {
      const data = await res.json();
      const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (raw.length > 120) {
        return sanitizePostMarkdown(raw, `Guia Completo sobre ${theme}`, '');
      }
    }
  } catch {
    // Fall back cleanly
  }
  return generateFallbackStarterPost(theme, description);
}

async function consolidateArticlesToGithub({ ownerRepo, articles, token, branch = 'main' }) {
  const refRes = await fetch(
    `https://api.github.com/repos/${ownerRepo}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers: githubHeaders(token) }
  );

  if (!refRes.ok) {
    // Fallback to Contents API per file if branch ref doesn't exist yet
    let saved = 0;
    for (const art of articles) {
      if (!art || !art.fileName || !art.content) continue;
      const cleanName = String(art.fileName).replace(/^.*[\\/]/, '');
      const put = await githubPutFile({
        ownerRepo,
        path: `src/content/blog/${cleanName}`,
        contentBase64: utf8ToBase64(String(art.content)),
        message: `Add post: ${cleanName}`,
        token,
        branch,
      });
      if (put.ok) saved++;
    }
    return { ok: saved > 0, count: saved };
  }

  const refData = await refRes.json();
  const baseCommitSha = refData?.object?.sha;
  if (!baseCommitSha) {
    return { ok: false, error: 'Não foi possível localizar o commit base da branch main.' };
  }

  const commitRes = await fetch(`https://api.github.com/repos/${ownerRepo}/git/commits/${baseCommitSha}`, {
    headers: githubHeaders(token),
  });
  if (!commitRes.ok) {
    return { ok: false, error: `Falha ao ler commit base (${commitRes.status}).` };
  }
  const commitData = await commitRes.json();
  const baseTreeSha = commitData?.tree?.sha;

  // Create blobs in parallel batches (up to 10 at a time)
  const treeEntries = [];
  const validArticles = articles.filter((a) => a && a.fileName && a.content);

  for (let i = 0; i < validArticles.length; i += 10) {
    const chunk = validArticles.slice(i, i + 10);
    const results = await Promise.all(
      chunk.map(async (art) => {
        const cleanName = String(art.fileName).replace(/^.*[\\/]/, '');
        const blobRes = await fetch(`https://api.github.com/repos/${ownerRepo}/git/blobs`, {
          method: 'POST',
          headers: githubHeaders(token, true),
          body: JSON.stringify({
            content: utf8ToBase64(String(art.content)),
            encoding: 'base64',
          }),
        });
        if (!blobRes.ok) {
          const errTxt = await blobRes.text().catch(() => '');
          throw new Error(`Erro ao criar blob (${blobRes.status}): ${errTxt.slice(0, 150)}`);
        }
        const blob = await blobRes.json();
        return {
          path: `src/content/blog/${cleanName}`,
          mode: '100644',
          type: 'blob',
          sha: blob.sha,
        };
      })
    );
    treeEntries.push(...results);
  }

  if (treeEntries.length === 0) {
    return { ok: false, error: 'Nenhum artigo válido para enviar.' };
  }

  const treeRes = await fetch(`https://api.github.com/repos/${ownerRepo}/git/trees`, {
    method: 'POST',
    headers: githubHeaders(token, true),
    body: JSON.stringify({
      base_tree: baseTreeSha,
      tree: treeEntries,
    }),
  });
  if (!treeRes.ok) {
    const errTxt = await treeRes.text().catch(() => '');
    return { ok: false, error: `Erro ao criar árvore Git (${treeRes.status}): ${errTxt.slice(0, 200)}` };
  }
  const treeData = await treeRes.json();

  const newCommitRes = await fetch(`https://api.github.com/repos/${ownerRepo}/git/commits`, {
    method: 'POST',
    headers: githubHeaders(token, true),
    body: JSON.stringify({
      message: `feat(blog): deploy ${treeEntries.length} artigos via Gerador Ninja`,
      tree: treeData.sha,
      parents: [baseCommitSha],
    }),
  });
  if (!newCommitRes.ok) {
    const errTxt = await newCommitRes.text().catch(() => '');
    return { ok: false, error: `Erro ao criar commit (${newCommitRes.status}): ${errTxt.slice(0, 200)}` };
  }
  const newCommit = await newCommitRes.json();

  const updateRefRes = await fetch(
    `https://api.github.com/repos/${ownerRepo}/git/refs/heads/${encodeURIComponent(branch)}`,
    {
      method: 'PATCH',
      headers: githubHeaders(token, true),
      body: JSON.stringify({ sha: newCommit.sha, force: false }),
    }
  );
  if (!updateRefRes.ok) {
    const errTxt = await updateRefRes.text().catch(() => '');
    return { ok: false, error: `Erro ao atualizar branch ${branch} (${updateRefRes.status}): ${errTxt.slice(0, 200)}` };
  }

  return { ok: true, count: treeEntries.length, commitSha: newCommit.sha };
}

async function handleApiRequest(request, env, ctx, url) {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
    logEvent('error', 'missing_supabase_config', { pathname });
    return jsonResponse({ error: 'Configuração do Supabase ausente no Worker.' }, 500);
  }

  // Health check
  if (pathname === '/api/health' && method === 'GET') {
    return jsonResponse({
      ok: true,
      runtime: 'cloudflare-workers',
      supabaseConfigured: true,
    });
  }

  // Public runtime config
  if (pathname === '/api/config' && method === 'GET') {
    return jsonResponse({
      googleClientId: env.GOOGLE_CLIENT_ID || '',
      supabaseUrl: env.SUPABASE_URL,
      supabaseAnonKey: env.SUPABASE_ANON_KEY,
    });
  }

  // Email + Password login via Supabase Auth
  if (pathname === '/api/login' && method === 'POST') {
    const body = await readJsonBody(request);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!email || !password) {
      return jsonResponse({ error: 'E-mail e senha são obrigatórios.' }, 400);
    }

    const authRes = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: supabaseHeaders(env),
      body: JSON.stringify({ email, password }),
    });

    const authData = await authRes.json().catch(() => ({}));
    if (!authRes.ok || !authData.access_token || !authData.user) {
      logEvent('warn', 'login_failed', { email, status: authRes.status });
      return jsonResponse({ error: 'E-mail ou senha incorretos.' }, 401);
    }

    const { profile, sites } = await fetchUserProfileAndSites(env, authData.user.id, authData.access_token);

    if (!profile) {
      logEvent('warn', 'profile_missing', { userId: authData.user.id, email });
      return jsonResponse({ error: 'Perfil de usuário não encontrado.' }, 404);
    }

    if (!profile.approved) {
      return jsonResponse(
        {
          error: 'Ativação pendente.',
          requiresPayment: true,
          email: profile.email || email,
        },
        403
      );
    }

    logEvent('info', 'login_success', { userId: authData.user.id, sitesCount: sites.length });

    return jsonResponse({
      success: true,
      token: authData.access_token,
      user: formatUserPayload(profile, sites, email),
    });
  }

  // Google ID Token login via Supabase Auth
  if (pathname === '/api/auth/google' && method === 'POST') {
    const body = await readJsonBody(request);
    const idToken = typeof body.idToken === 'string' ? body.idToken : '';
    if (!idToken) {
      return jsonResponse({ error: 'ID Token do Google é obrigatório.' }, 400);
    }

    const authRes = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=id_token`, {
      method: 'POST',
      headers: supabaseHeaders(env),
      body: JSON.stringify({ provider: 'google', id_token: idToken }),
    });

    const authData = await authRes.json().catch(() => ({}));
    if (!authRes.ok || !authData.access_token || !authData.user) {
      return jsonResponse({ error: authData.msg || authData.error_description || 'Falha no login com Google.' }, 400);
    }

    const { profile, sites } = await fetchUserProfileAndSites(env, authData.user.id, authData.access_token);
    if (!profile) {
      return jsonResponse({ error: 'Ativação pendente.', requiresPayment: true, email: authData.user.email }, 403);
    }
    if (!profile.approved) {
      return jsonResponse({ error: 'Ativação pendente.', requiresPayment: true, email: profile.email }, 403);
    }

    return jsonResponse({
      success: true,
      token: authData.access_token,
      user: formatUserPayload(profile, sites, authData.user.email || ''),
    });
  }

  // Register via Supabase Auth
  if (pathname === '/api/register' && method === 'POST') {
    const body = await readJsonBody(request);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!name || !email || !password) {
      return jsonResponse({ error: 'Todos os campos são obrigatórios.' }, 400);
    }

    const signupRes = await fetch(`${env.SUPABASE_URL}/auth/v1/signup`, {
      method: 'POST',
      headers: supabaseHeaders(env),
      body: JSON.stringify({ email, password, data: { name } }),
    });
    const signupData = await signupRes.json().catch(() => ({}));
    if (!signupRes.ok) {
      return jsonResponse({ error: signupData.msg || signupData.error_description || 'Erro ao realizar cadastro.' }, 400);
    }

    return jsonResponse({
      success: true,
      requiresPayment: true,
      email,
      message: 'Cadastro realizado com sucesso! Ative sua conta para continuar.',
    });
  }

  // Get authenticated user profile + sites (supports both /api/get-profile and /api/profile)
  if ((pathname === '/api/get-profile' || pathname === '/api/profile') && method === 'GET') {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);

    const { profile, sites } = await fetchUserProfileAndSites(env, auth.user.id, auth.token);
    if (!profile) {
      return jsonResponse({ error: 'Perfil não encontrado.' }, 404);
    }

    const userPayload = formatUserPayload(profile, sites, auth.user.email || '');
    return jsonResponse({
      success: true,
      githubToken: userPayload.githubToken,
      vercelToken: userPayload.vercelToken,
      email: userPayload.email,
      user: userPayload,
    });
  }

  // Save user settings/tokens under RLS
  if (pathname === '/api/save-settings' && method === 'POST') {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);

    const body = await readJsonBody(request);
    const { githubToken, vercelToken, vercelTeamId, geminiApiKey, pexelsApiKey, onboardingComplete } = body;

    let formattedGeminiKey = geminiApiKey;
    if (pexelsApiKey !== undefined) {
      const currentGemini = typeof geminiApiKey === 'string' ? geminiApiKey : '';
      const geminiPart = currentGemini.includes('|||') ? currentGemini.split('|||')[0] : currentGemini;
      formattedGeminiKey = pexelsApiKey ? `${geminiPart}|||${pexelsApiKey}` : geminiPart;
    }

    const patch = {};
    if (githubToken !== undefined) patch.github_token = encodeToken(githubToken);
    if (vercelToken !== undefined) patch.vercel_token = encodeToken(vercelToken);
    if (vercelTeamId !== undefined) patch.vercel_team_id = vercelTeamId;
    if (formattedGeminiKey !== undefined) patch.gemini_api_key = encodeToken(formattedGeminiKey);
    if (onboardingComplete !== undefined) patch.onboarding_complete = !!onboardingComplete;

    if (Object.keys(patch).length > 0) {
      const updateRes = await fetch(`${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(auth.user.id)}`, {
        method: 'PATCH',
        headers: supabaseHeaders(env, auth.token, { Prefer: 'return=representation' }),
        body: JSON.stringify(patch),
      });
      if (!updateRes.ok) {
        const errText = await updateRes.text();
        logEvent('error', 'save_settings_failed', { userId: auth.user.id, status: updateRes.status });
        return jsonResponse({ error: 'Falha ao salvar configurações no Supabase.', details: errText }, 500);
      }
    }

    const { profile, sites } = await fetchUserProfileAndSites(env, auth.user.id, auth.token);
    return jsonResponse({
      success: true,
      user: formatUserPayload(profile, sites, auth.user.email || ''),
    });
  }

  // Sync user sites under RLS (check-then-insert/update to stay safe regardless of unique constraints)
  if (pathname === '/api/sync-sites' && method === 'POST') {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);

    const body = await readJsonBody(request);
    if (!Array.isArray(body.sites)) {
      return jsonResponse({ error: 'A lista de sites é obrigatória.' }, 400);
    }

    const existingRes = await fetch(
      `${env.SUPABASE_URL}/rest/v1/sites?user_id=eq.${encodeURIComponent(auth.user.id)}&select=id,repo_name`,
      { method: 'GET', headers: supabaseHeaders(env, auth.token) }
    );
    const existingRows = existingRes.ok ? await existingRes.json() : [];
    const existingByRepo = new Map();
    if (Array.isArray(existingRows)) {
      for (const row of existingRows) {
        if (row.repo_name) existingByRepo.set(row.repo_name, row.id);
      }
    }

    for (const site of body.sites) {
      if (!site || !site.repoName) continue;
      const payload = {
        theme: site.theme || site.repoName,
        custom_domain: site.customDomain || '',
        deploy_url: site.deployUrl || '',
      };

      const existingId = existingByRepo.get(site.repoName);
      if (existingId) {
        await fetch(`${env.SUPABASE_URL}/rest/v1/sites?id=eq.${encodeURIComponent(existingId)}`, {
          method: 'PATCH',
          headers: supabaseHeaders(env, auth.token),
          body: JSON.stringify(payload),
        });
      } else {
        await fetch(`${env.SUPABASE_URL}/rest/v1/sites`, {
          method: 'POST',
          headers: supabaseHeaders(env, auth.token),
          body: JSON.stringify({
            user_id: auth.user.id,
            repo_name: site.repoName,
            ...payload,
          }),
        });
      }
    }

    const { sites } = await fetchUserProfileAndSites(env, auth.user.id, auth.token);
    return jsonResponse({ success: true, sites });
  }

  // List all blogs for the authenticated user (used by Máquina Infinita / colab.js)
  if (pathname === '/api/all-blogs' && method === 'GET') {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);

    const { sites } = await fetchUserProfileAndSites(env, auth.user.id, auth.token);
    return jsonResponse({
      success: true,
      blogs: sites.map((s) => ({
        repoName: s.repoName,
        theme: s.theme || s.repoName,
        deployUrl: s.deployUrl || '',
        customDomain: s.customDomain || '',
      })),
    });
  }

  // Network blogs list (read-only seed for backlinks tab)
  if (pathname === '/api/network-blogs' && method === 'GET') {
    return jsonResponse({ success: true, blogs: DEFAULT_NETWORK_BLOGS });
  }

  // Multi-generator: Start batch article generation via Colab + GitHub Contents API
  if (pathname === '/api/multi-generator/start' && method === 'POST') {
    const body = await readJsonBody(request);
    const repoName = typeof body.repoName === 'string' ? body.repoName.trim() : '';
    const tunnelUrl = typeof body.tunnelUrl === 'string' ? body.tunnelUrl.trim() : '';
    const rawVolume = Number(body.volume);
    const volume = Number.isFinite(rawVolume) && rawVolume > 0 ? Math.min(Math.floor(rawVolume), 100) : 0;
    const affiliateLink = typeof body.affiliateLink === 'string' ? body.affiliateLink.trim() : '';

    if (!repoName || !tunnelUrl || !volume) {
      return jsonResponse({ error: 'repoName, tunnelUrl e volume são obrigatórios.' }, 400);
    }

    if (!/^https?:\/\//i.test(tunnelUrl)) {
      return jsonResponse({ error: 'tunnelUrl inválida. Use http:// ou https://.' }, 400);
    }

    const creds = await resolveUserCredentialsFromJwt(request, env);
    const gToken = isValidGithubToken(body.githubToken) ? body.githubToken.trim() : creds.githubToken;
    const geminiKey = getValidGeminiKey(body.geminiApiKey) || creds.geminiKey;

    if (!gToken) {
      return jsonResponse(
        { error: 'Token do GitHub válido não encontrado. Configure seu GitHub Token em Configurações.' },
        400
      );
    }

    const { owner, ownerRepo } = await resolveGithubOwnerAndRepo(repoName, gToken);

    ctx.waitUntil(
      runMultiGeneratorJob({
        env,
        repoName,
        tunnelUrl,
        volume,
        affiliateLink,
        gToken,
        ghUser: owner,
        ownerRepo,
        geminiKey,
      })
    );

    return jsonResponse({
      success: true,
      message: 'Fábrica de escala iniciada em background (Cloudflare Workers)',
      repoName,
      ownerRepo,
      volume,
    });
  }

  // Single post direct publish to GitHub (replaces legacy local disk queue)
  if (pathname === '/api/queue-single-post' && method === 'POST') {
    const body = await readJsonBody(request);
    const repoName = typeof body.repoName === 'string' ? body.repoName.trim() : '';
    const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    const content = typeof body.content === 'string' ? body.content : '';
    const imageName = typeof body.imageName === 'string' ? body.imageName.trim() : '';
    const fileData = typeof body.fileData === 'string' ? body.fileData : '';

    if (!repoName || !fileName || !content) {
      return jsonResponse({ error: 'Parâmetros inválidos para publicação.' }, 400);
    }

    const creds = await resolveUserCredentialsFromJwt(request, env);
    const gToken = isValidGithubToken(body.githubToken) ? body.githubToken.trim() : creds.githubToken;
    if (!gToken) {
      return jsonResponse(
        { error: 'Token do GitHub válido não encontrado. Configure seu GitHub Token em Configurações.' },
        400
      );
    }

    const { ownerRepo } = await resolveGithubOwnerAndRepo(repoName, gToken);

    if (fileData && imageName) {
      const safeImageName = imageName.replace(/^.*[\\/]/, '');
      const imgRes = await githubPutFile({
        ownerRepo,
        path: `public/images/posts/${safeImageName}`,
        contentBase64: fileData,
        message: `Add image: ${safeImageName}`,
        token: gToken,
      });
      if (!imgRes.ok) {
        logEvent('warn', 'queue_single_post_image_failed', { ownerRepo, status: imgRes.status });
      }
    }

    const cleanFileName = fileName.replace(/^.*[\\/]/, '');
    const postRes = await githubPutFile({
      ownerRepo,
      path: `src/content/blog/${cleanFileName}`,
      contentBase64: utf8ToBase64(content),
      message: `Add post: ${cleanFileName}`,
      token: gToken,
    });

    if (!postRes.ok) {
      return jsonResponse(
        { error: 'Erro ao publicar artigo no GitHub.', status: postRes.status, details: postRes.error },
        postRes.status >= 400 && postRes.status < 600 ? postRes.status : 500
      );
    }

    return jsonResponse({
      success: true,
      message: 'Artigo publicado diretamente no GitHub!',
      ownerRepo,
      fileName: cleanFileName,
    });
  }

  // Legacy consolidate-queue endpoint (no local disk queue on Workers)
  if (pathname === '/api/consolidate-queue' && method === 'POST') {
    return jsonResponse({
      success: true,
      message: 'No Cloudflare Workers os artigos são enviados diretamente ao GitHub (sem fila local).',
    });
  }

  // Colab tunnel webhook (per-isolate cache; note: for cross-POP persistence add KV)
  if (pathname === '/api/register-tunnel' && method === 'POST') {
    const body = await readJsonBody(request);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const tunnelUrl = typeof body.tunnel_url === 'string' ? body.tunnel_url.trim() : '';
    if (!email || !tunnelUrl) {
      return jsonResponse({ error: 'Email e tunnel_url são obrigatórios.' }, 400);
    }
    if (!/^https?:\/\//i.test(tunnelUrl)) {
      return jsonResponse({ error: 'tunnel_url inválida.' }, 400);
    }
    tunnelCache.set(email, { url: tunnelUrl, updatedAt: Date.now() });
    logEvent('info', 'tunnel_registered', { email });
    return jsonResponse({ success: true });
  }

  if (pathname === '/api/get-tunnel' && method === 'GET') {
    const email = (url.searchParams.get('email') || '').trim().toLowerCase();
    if (!email) return jsonResponse({ error: 'Email é obrigatório.' }, 400);
    const entry = tunnelCache.get(email);
    if (entry && entry.url) {
      return jsonResponse({ success: true, tunnel_url: entry.url, updatedAt: entry.updatedAt });
    }
    return jsonResponse({ success: false });
  }

  // GitHub posts count helper (returns { success: true, count } expected by multi-generator UI)
  const postsCountMatch = pathname.match(/^\/api\/sites\/([^/]+)\/posts-count$/);
  if (postsCountMatch && method === 'GET') {
    const rawRepo = decodeURIComponent(postsCountMatch[1]);
    const creds = await resolveUserCredentialsFromJwt(request, env);
    const queryOwner = url.searchParams.get('owner');
    const target = queryOwner && !rawRepo.includes('/') ? `${queryOwner}/${rawRepo}` : rawRepo;
    const { ownerRepo } = await resolveGithubOwnerAndRepo(target, creds.githubToken);

    let ghRes = await fetch(`https://api.github.com/repos/${ownerRepo}/contents/src/content/blog`, {
      headers: githubHeaders(creds.githubToken),
    });
    if (ghRes.status === 401 && creds.githubToken) {
      ghRes = await fetch(`https://api.github.com/repos/${ownerRepo}/contents/src/content/blog`, {
        headers: githubHeaders(null),
      });
    }
    if (!ghRes.ok) {
      return jsonResponse({ success: true, count: 0, ownerRepo });
    }
    const items = await ghRes.json().catch(() => []);
    const count = Array.isArray(items) ? items.filter((i) => i.name && /\.(md|mdx)$/i.test(i.name)).length : 0;
    return jsonResponse({ success: true, count, ownerRepo });
  }

  // Deploy status helper (Cloudflare Workers static/edge deploys)
  const deployStatusMatch = pathname.match(/^\/api\/sites\/([^/]+)\/deploy-status$/);
  if (deployStatusMatch && method === 'GET') {
    return jsonResponse({
      success: true,
      ready: true,
      state: 'READY',
      provider: 'cloudflare-workers',
    });
  }

  // Configure custom domain on Cloudflare Workers + sync to Supabase
  if (pathname === '/api/configure-domain' && method === 'POST') {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);

    const body = await readJsonBody(request);
    const repoName = typeof body.repoName === 'string' ? body.repoName.trim() : '';
    const rawDomain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : '';
    const domain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');

    if (!repoName || !domain) {
      return jsonResponse({ error: 'Nome do repositório e domínio são obrigatórios.' }, 400);
    }

    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
      return jsonResponse({ error: 'Domínio inválido. Informe um domínio válido (ex: meusite.com.br).' }, 400);
    }

    const cfToken =
      (typeof body.cloudflareToken === 'string' && body.cloudflareToken.trim()) || env.CLOUDFLARE_API_TOKEN;
    const cfAccountId =
      (typeof body.cloudflareAccountId === 'string' && body.cloudflareAccountId.trim()) || env.CLOUDFLARE_ACCOUNT_ID;

    if (!cfToken || !cfAccountId) {
      return jsonResponse(
        { error: 'Credenciais da Cloudflare não configuradas no Worker (CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID).' },
        500
      );
    }

    const cleanRepoName = repoName.includes('/') ? repoName.split('/')[1] : repoName;
    const workerName =
      (typeof body.serviceName === 'string' && body.serviceName.trim()) || cleanRepoName;

    let zoneInfo = null;
    if (typeof body.zoneId === 'string' && body.zoneId.trim()) {
      zoneInfo = { id: body.zoneId.trim(), created: false, status: 'active', nameServers: [] };
    } else {
      zoneInfo = await resolveOrCreateCloudflareZone(domain, cfAccountId, cfToken);
    }

    if (!zoneInfo || zoneInfo.error || !zoneInfo.id) {
      return jsonResponse(
        {
          error:
            (zoneInfo && zoneInfo.error) ||
            `Não foi possível localizar ou criar a zona para ${domain} na Cloudflare.`,
        },
        400
      );
    }

    const zoneId = zoneInfo.id;

    const cfRes = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccountId)}/workers/domains`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${cfToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          hostname: domain,
          service: workerName,
          environment: 'production',
          zone_id: zoneId,
          override_existing_origin: true,
        }),
      }
    );

    const cfData = await cfRes.json().catch(() => ({}));
    if (!cfRes.ok || !cfData.success) {
      const cfMsg =
        (Array.isArray(cfData.errors) && cfData.errors[0] && cfData.errors[0].message) ||
        'Erro ao vincular domínio no Cloudflare Workers.';
      logEvent('error', 'configure_domain_cloudflare_failed', {
        domain,
        workerName,
        status: cfRes.status,
        error: cfMsg,
      });
      return jsonResponse({ error: cfMsg, details: cfData.errors || null, nameServers: zoneInfo.nameServers }, 400);
    }

    const updatedSites = await upsertUserSiteInSupabase(env, auth.user.id, auth.token, {
      repoName,
      customDomain: domain,
      deployUrl: `https://${domain}`,
    });

    logEvent('info', 'configure_domain_success', {
      domain,
      workerName,
      zoneId,
      zoneCreated: zoneInfo.created,
      userId: auth.user.id,
    });

    return jsonResponse({
      success: true,
      domain,
      workerName,
      zoneId,
      zoneCreated: zoneInfo.created,
      zoneStatus: zoneInfo.status,
      nameServers: zoneInfo.nameServers,
      sites: updatedSites,
    });
  }

  // Safira AI Chatbot
  if (pathname === '/api/safira/chat' && method === 'POST') {
    const body = await readJsonBody(request);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const history = Array.isArray(body.history) ? body.history : [];
    if (!message) {
      return jsonResponse({ error: 'Mensagem é obrigatória.' }, 400);
    }

    const creds = await resolveUserCredentialsFromJwt(request, env);
    let userName = 'Usuário';
    let userSites = [];
    if (creds.user) {
      const bearer = getBearerToken(request);
      const { profile, sites } = await fetchUserProfileAndSites(env, creds.user.id, bearer);
      if (profile && profile.name) userName = profile.name;
      if (Array.isArray(sites)) userSites = sites;
    }

    const apiKey =
      getValidGeminiKey(body.geminiApiKey) ||
      creds.geminiKey ||
      getValidGeminiKey(env.GEMINI_API_KEY);

    if (!apiKey) {
      return jsonResponse(
        { error: 'Chave da API Gemini não configurada. Salve sua chave Gemini em Configurações para usar a Safira.' },
        400
      );
    }

    const sitesSummary =
      userSites.length > 0
        ? userSites.map((s) => `- ${s.repoName} (${s.customDomain || s.deployUrl || 'sem domínio'})`).join('\n')
        : 'Nenhum blog cadastrado ainda.';

    const systemInstruction = `Você é a Safira, a assistente de IA oficial do Gerador Ninja (rodando em Cloudflare Workers).
Você conversa com ${userName} em português do Brasil de forma objetiva, prestativa e bem formatada.
NUNCA exiba ou revele tokens, senhas ou chaves de API.

Blogs atuais do usuário:
${sitesSummary}

Se o usuário pedir explicitamente para navegar ou executar uma ação no painel, inclua uma tag ACTION no final:
- [[ACTION: {"type": "navigate", "view": "dashboard"}]] (views: dashboard, newSite, niche, multiGenerator, backlinkTracker, siloStructure, settings, imagesPanel)
- [[ACTION: {"type": "add-panel"}]] (quando pedir para adicionar painel no gerador em lote)`;

    const contents = [];
    for (const msg of history.slice(-12)) {
      if (!msg || !msg.text) continue;
      contents.push({
        role: msg.role === 'user' ? 'user' : 'model',
        parts: [{ text: String(msg.text) }],
      });
    }
    contents.push({ role: 'user', parts: [{ text: message }] });

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents,
          systemInstruction: { parts: [{ text: systemInstruction }] },
        }),
      }
    );

    const geminiData = await geminiRes.json().catch(() => ({}));
    const reply = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!geminiRes.ok || !reply) {
      const apiMsg = geminiData?.error?.message || '';
      logEvent('error', 'safira_gemini_error', { status: geminiRes.status, apiMsg });
      if (apiMsg.includes('API key not valid') || geminiRes.status === 400 || geminiRes.status === 403) {
        return jsonResponse(
          {
            error: 'Sua chave da API Gemini está inválida ou expirada. Atualize-a em Configurações.',
            details: geminiData.error || null,
          },
          400
        );
      }
      return jsonResponse({ error: 'Erro ao obter resposta da Safira.', details: geminiData.error || null }, 500);
    }

    return jsonResponse({ success: true, message: reply });
  }

  // List blog articles from GitHub
  if (pathname === '/api/blog-articles' && method === 'GET') {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);

    const selectedBlog = (url.searchParams.get('blog') || '').trim();
    if (!selectedBlog) {
      return jsonResponse({ error: 'O parâmetro blog é obrigatório.' }, 400);
    }

    const { profile } = await fetchUserProfileAndSites(env, auth.user.id, auth.token);
    const queryToken = url.searchParams.get('githubToken');
    const profileToken = decodeToken((profile && profile.github_token) || '');
    const resolvedToken = isValidGithubToken(queryToken)
      ? queryToken.trim()
      : isValidGithubToken(profileToken)
      ? profileToken.trim()
      : null;

    const { ownerRepo } = await resolveGithubOwnerAndRepo(selectedBlog, resolvedToken);
    let contentsRes = await fetch(
      `https://api.github.com/repos/${ownerRepo}/contents/src/content/blog?ref=main`,
      { headers: githubHeaders(resolvedToken) }
    );
    if (contentsRes.status === 401 && resolvedToken) {
      contentsRes = await fetch(
        `https://api.github.com/repos/${ownerRepo}/contents/src/content/blog?ref=main`,
        { headers: githubHeaders(null) }
      );
    }

    if (!contentsRes.ok) {
      if (contentsRes.status === 404) {
        return jsonResponse({ success: true, articles: [], ownerRepo });
      }
      const errBody = await contentsRes.text().catch(() => '');
      return jsonResponse(
        { error: `Falha ao listar artigos no GitHub (${contentsRes.status}).`, details: errBody.slice(0, 200) },
        contentsRes.status
      );
    }

    const items = await contentsRes.json().catch(() => []);
    const mdFiles = Array.isArray(items)
      ? items.filter((f) => f && f.name && /\.(md|mdx)$/i.test(f.name)).slice(0, 45)
      : [];

    const articles = await Promise.all(
      mdFiles.map(async (f) => {
        const slug = f.name.replace(/\.(md|mdx)$/i, '');
        try {
          if (!f.download_url) return { title: slug, slug, heroImage: '' };
          const fileRes = await fetch(f.download_url, { headers: { 'User-Agent': 'geradorninja-worker' } });
          if (!fileRes.ok) return { title: slug, slug, heroImage: '' };
          const mdText = await fileRes.text();
          const meta = parseFrontmatter(mdText);
          return {
            title: meta.title || slug,
            slug,
            heroImage: meta.heroImage || '',
          };
        } catch {
          return { title: slug, slug, heroImage: '' };
        }
      })
    );

    return jsonResponse({ success: true, articles, ownerRepo });
  }

  // Update an article's featured image in GitHub
  if (pathname === '/api/update-article-image' && method === 'POST') {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);

    const body = await readJsonBody(request);
    const selectedBlog = typeof body.blog === 'string' ? body.blog.trim() : '';
    const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
    const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';

    if (!selectedBlog || !slug || !imageUrl) {
      return jsonResponse({ error: 'blog, slug e imageUrl são obrigatórios.' }, 400);
    }

    const { profile } = await fetchUserProfileAndSites(env, auth.user.id, auth.token);
    const profileToken = decodeToken((profile && profile.github_token) || '');
    const gToken = isValidGithubToken(body.githubToken)
      ? body.githubToken.trim()
      : isValidGithubToken(profileToken)
      ? profileToken.trim()
      : null;

    if (!gToken) {
      return jsonResponse(
        { error: 'Token do GitHub válido não encontrado. Configure seu GitHub Token em Configurações.' },
        400
      );
    }

    const { ownerRepo } = await resolveGithubOwnerAndRepo(selectedBlog, gToken);
    const imgName = `${slug.replace(/^.*[\\/]/, '')}.jpg`;
    const localImagePath = `/images/posts/${imgName}`;

    let imgBase64 = null;
    if (imageUrl.startsWith('data:')) {
      const commaIdx = imageUrl.indexOf(',');
      if (commaIdx === -1) return jsonResponse({ error: 'Data URL de imagem inválida.' }, 400);
      imgBase64 = imageUrl.slice(commaIdx + 1);
    } else if (/^https?:\/\//i.test(imageUrl)) {
      const imgRes = await fetch(imageUrl);
      if (!imgRes.ok) {
        return jsonResponse({ error: `Falha ao baixar imagem (${imgRes.status}).` }, 400);
      }
      const bytes = new Uint8Array(await imgRes.arrayBuffer());
      imgBase64 = bytesToBase64(bytes);
    } else {
      return jsonResponse({ error: 'imageUrl deve começar com http://, https:// ou data:.' }, 400);
    }

    const imgUpload = await githubPutFile({
      ownerRepo,
      path: `public/images/posts/${imgName}`,
      contentBase64: imgBase64,
      message: `Update image for ${slug}`,
      token: gToken,
    });
    if (!imgUpload.ok) {
      return jsonResponse({ error: 'Erro ao salvar imagem no GitHub.', details: imgUpload.error }, 500);
    }

    const mdPath = `src/content/blog/${slug}.md`;
    const mdGetRes = await fetch(
      `https://api.github.com/repos/${ownerRepo}/contents/${mdPath.split('/').map(encodeURIComponent).join('/')}?ref=main`,
      { headers: githubHeaders(gToken) }
    );
    if (!mdGetRes.ok) {
      return jsonResponse({ error: `Artigo ${mdPath} não encontrado no GitHub.` }, 404);
    }

    const mdObj = await mdGetRes.json();
    const binary = atob(String(mdObj.content || '').replace(/\s+/g, ''));
    const mdBytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) mdBytes[i] = binary.charCodeAt(i);
    let mdContent = new TextDecoder().decode(mdBytes);

    if (/heroImage:\s*["'][^"']*["']/.test(mdContent)) {
      mdContent = mdContent.replace(/heroImage:\s*["'][^"']*["']/g, `heroImage: "${localImagePath}"`);
    } else if (/^---\r?\n/.test(mdContent)) {
      mdContent = mdContent.replace(/^---\r?\n/, `---\nheroImage: "${localImagePath}"\n`);
    }

    const mdUpdateRes = await fetch(
      `https://api.github.com/repos/${ownerRepo}/contents/${mdPath.split('/').map(encodeURIComponent).join('/')}`,
      {
        method: 'PUT',
        headers: githubHeaders(gToken, true),
        body: JSON.stringify({
          message: `Update heroImage for ${slug}`,
          content: utf8ToBase64(mdContent),
          sha: mdObj.sha,
          branch: 'main',
        }),
      }
    );

    if (!mdUpdateRes.ok) {
      const errText = await mdUpdateRes.text().catch(() => '');
      return jsonResponse({ error: 'Erro ao atualizar frontmatter do artigo no GitHub.', details: errText }, 500);
    }

    return jsonResponse({ success: true, imageUrl: localImagePath, ownerRepo });
  }

  // Create new blog repository via GitHub API + seed Astro starter + save to Supabase
  if (pathname === '/api/generate' && method === 'POST') {
    const auth = await getAuthenticatedUser(request, env);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);

    const body = await readJsonBody(request);
    const theme = typeof body.theme === 'string' && body.theme.trim() ? body.theme.trim() : 'Blog IA';
    const themeDescription =
      typeof body.themeDescription === 'string'
        ? body.themeDescription.trim()
        : typeof body.description === 'string'
        ? body.description.trim()
        : '';

    const { profile } = await fetchUserProfileAndSites(env, auth.user.id, auth.token);
    const profileGhToken = decodeToken((profile && profile.github_token) || '');
    const gToken = isValidGithubToken(body.githubToken)
      ? body.githubToken.trim()
      : isValidGithubToken(profileGhToken)
      ? profileGhToken.trim()
      : null;

    if (!gToken) {
      return jsonResponse(
        { error: 'Token do GitHub válido não encontrado. Configure seu GitHub Token em Configurações.' },
        400
      );
    }

    const geminiKey =
      getValidGeminiKey(body.geminiKey) ||
      getValidGeminiKey((profile && profile.gemini_api_key) || '') ||
      getValidGeminiKey(env.GEMINI_API_KEY);

    const rawRepo =
      typeof body.repoName === 'string' && body.repoName.trim()
        ? body.repoName.trim()
        : `afiliados-blog-${slugifyTitle(theme)}`;
    const cleanRepoName = rawRepo.includes('/') ? rawRepo.split('/')[1] : rawRepo;
    const { owner, ownerRepo } = await resolveGithubOwnerAndRepo(rawRepo, gToken);

    const githubSafeDescription = themeDescription
      .replace(/[\r\n\t]/g, ' ')
      .replace(/[^\x20-\x7E]/g, '')
      .slice(0, 150)
      .trim();

    // Check if repo already exists, otherwise create it
    let repoCreated = false;
    const checkRepoRes = await fetch(`https://api.github.com/repos/${ownerRepo}`, {
      headers: githubHeaders(gToken),
    });

    if (checkRepoRes.status === 404) {
      const createRes = await fetch('https://api.github.com/user/repos', {
        method: 'POST',
        headers: githubHeaders(gToken, true),
        body: JSON.stringify({
          name: cleanRepoName,
          description: `Blog: ${theme}. ${githubSafeDescription}`.slice(0, 200),
          private: false,
          auto_init: true,
        }),
      });
      if (!createRes.ok) {
        const errData = await createRes.json().catch(() => ({}));
        return jsonResponse(
          { error: 'Falha ao criar repositório no GitHub.', details: errData },
          createRes.status >= 400 && createRes.status < 600 ? createRes.status : 500
        );
      }
      repoCreated = true;
    }

    // Seed starter Astro config + first post
    const pkgJson = JSON.stringify(
      {
        name: cleanRepoName,
        type: 'module',
        version: '0.0.1',
        scripts: { dev: 'astro dev', build: 'astro build', preview: 'astro preview' },
        dependencies: { astro: '^4.15.0' },
      },
      null,
      2
    );
    const constsTs = `export const SITE_TITLE = ${JSON.stringify(theme)};\nexport const SITE_DESCRIPTION = ${JSON.stringify(
      themeDescription || `Guia completo sobre ${theme}`
    )};\n`;
    const starterMd = await generateStarterPost(theme, themeDescription, geminiKey);

    await githubPutFile({
      ownerRepo,
      path: 'package.json',
      contentBase64: utf8ToBase64(pkgJson),
      message: 'chore: initialize Astro package.json',
      token: gToken,
    });
    await githubPutFile({
      ownerRepo,
      path: 'src/consts.ts',
      contentBase64: utf8ToBase64(constsTs),
      message: 'chore: configure site title and description',
      token: gToken,
    });
    await githubPutFile({
      ownerRepo,
      path: 'src/content/blog/guia-completo.md',
      contentBase64: utf8ToBase64(starterMd),
      message: 'feat: add initial SEO starter post',
      token: gToken,
    });

    const customDomain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : '';
    const deployUrl = customDomain
      ? `https://${customDomain.replace(/^https?:\/\//i, '')}`
      : `https://${cleanRepoName}.workers.dev`;

    const updatedSites = await upsertUserSiteInSupabase(env, auth.user.id, auth.token, {
      repoName: cleanRepoName,
      theme,
      customDomain,
      deployUrl,
    });

    logEvent('info', 'generate_blog_success', { ownerRepo, repoCreated, userId: auth.user.id });

    return jsonResponse({
      success: true,
      repoName: cleanRepoName,
      repoUrl: `https://github.com/${ownerRepo}`,
      deployUrl,
      vercelProjectId: cleanRepoName,
      vercelDeploymentId: 'cloudflare-ready',
      sites: updatedSites,
    });
  }

  // Deployment status check (handles cloudflare-ready immediately)
  const deploymentStatusMatch = pathname.match(/^\/api\/deployment-status\/([^/]+)$/);
  if (deploymentStatusMatch && method === 'GET') {
    const id = decodeURIComponent(deploymentStatusMatch[1]);
    if (id === 'cloudflare-ready' || id === 'undefined' || id === 'null') {
      return jsonResponse({ success: true, readyState: 'READY', state: 'READY', ready: true });
    }
    return jsonResponse({ success: true, readyState: 'READY', state: 'READY', ready: true, id });
  }

  // Generate 20 SEO title ideas (Google Suggest + Gemini with smart fallback)
  if (pathname === '/api/generate-title-ideas' && method === 'POST') {
    const body = await readJsonBody(request);
    const keyword = typeof body.keyword === 'string' ? body.keyword.trim() : '';
    const theme = typeof body.theme === 'string' ? body.theme.trim() : 'Geral';
    const repoName = typeof body.repoName === 'string' ? body.repoName.trim() : '';

    if (!keyword) {
      return jsonResponse({ error: 'Palavra-chave semente é obrigatória.' }, 400);
    }

    const creds = await resolveUserCredentialsFromJwt(request, env);
    const gToken = isValidGithubToken(body.githubToken) ? body.githubToken.trim() : creds.githubToken;
    const apiKey =
      getValidGeminiKey(body.geminiApiKey) ||
      creds.geminiKey ||
      getValidGeminiKey(env.GEMINI_API_KEY);

    // 1. Fetch Google Autocomplete suggestions
    let suggestions = [];
    try {
      const sugRes = await fetch(
        `https://suggestqueries.google.com/complete/search?client=firefox&hl=pt-BR&q=${encodeURIComponent(keyword)}`,
        { headers: { 'User-Agent': 'geradorninja-worker' } }
      );
      if (sugRes.ok) {
        const sugData = await sugRes.json().catch(() => null);
        if (Array.isArray(sugData) && Array.isArray(sugData[1])) {
          suggestions = sugData[1].filter((s) => typeof s === 'string' && s.trim().length > 0).slice(0, 12);
        }
      }
    } catch {
      // Ignore suggest failure
    }

    // 2. Fetch existing post slugs from GitHub if repoName is provided
    let existingTitles = [];
    if (repoName && gToken) {
      try {
        const { ownerRepo } = await resolveGithubOwnerAndRepo(repoName, gToken);
        const ghRes = await fetch(`https://api.github.com/repos/${ownerRepo}/contents/src/content/blog?ref=main`, {
          headers: githubHeaders(gToken),
        });
        if (ghRes.ok) {
          const items = await ghRes.json().catch(() => []);
          if (Array.isArray(items)) {
            existingTitles = items
              .filter((f) => f && f.name && /\.(md|mdx)$/i.test(f.name))
              .slice(0, 40)
              .map((f) => f.name.replace(/\.(md|mdx)$/i, '').replace(/-/g, ' '));
          }
        }
      } catch {
        // Ignore existing titles lookup failure
      }
    }

    // 3. Try Gemini 2.5 Flash if key is available
    if (apiKey) {
      try {
        const uniqueSeed = crypto.randomUUID().slice(0, 8);
        const prompt = `Você é um especialista em SEO avançado e copywriting.
Gere EXATAMENTE 20 ideias de títulos de postagem de blog em português do Brasil para a palavra-chave "${keyword}" (tema do blog: "${theme}").
Código de variação criativa desta solicitação: ${uniqueSeed} (use ângulos inéditos e nunca repita títulos padronizados).
${suggestions.length > 0 ? `Sugestões do Google:\n${suggestions.map((s) => `- ${s}`).join('\n')}` : ''}
${existingTitles.length > 0 ? `Evite repetir estes artigos já publicados:\n${existingTitles.slice(0, 20).map((t) => `- ${t}`).join('\n')}` : ''}

Regras:
- Foque 100% na palavra-chave "${keyword}".
- Varie a primeira palavra e a estrutura de cada título.
- Misture comparativos, tutoriais, reviews, mitos, erros comuns e guias práticos.
- Retorne APENAS um array JSON válido de objetos com a propriedade "title". Exemplo: [{"title":"..."}]`;

        const gemRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 1.0 },
            }),
          }
        );

        if (gemRes.ok) {
          const gemData = await gemRes.json().catch(() => null);
          let rawText = gemData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
          rawText = rawText.trim().replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/\s*```$/, '').trim();
          const parsed = JSON.parse(rawText);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const ideas = parsed
              .map((item) => (typeof item === 'string' ? { title: item } : item && item.title ? { title: String(item.title) } : null))
              .filter(Boolean)
              .slice(0, 20);
            if (ideas.length > 0) {
              return jsonResponse({ success: true, ideas, source: 'gemini' });
            }
          }
        }
      } catch (err) {
        logEvent('warn', 'generate_title_ideas_gemini_fallback', {
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 4. Randomized unique title generator combining Google Suggest + 40+ diverse SEO structures
    const year = new Date().getFullYear();
    const cap = (str) => (str ? str.charAt(0).toUpperCase() + str.slice(1) : '');
    const shuffle = (arr) => {
      const copy = [...arr];
      const rnd = new Uint32Array(copy.length);
      crypto.getRandomValues(rnd);
      for (let i = copy.length - 1; i > 0; i--) {
        const j = rnd[i] % (i + 1);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    };

    const sugPool = shuffle(suggestions.map((s) => s.trim()).filter(Boolean));
    const numChoices = shuffle([3, 4, 5, 6, 7, 8, 9, 10, 12]);
    const pickSug = (idx) => sugPool[idx % (sugPool.length || 1)] || keyword;
    const pickNum = (idx) => numChoices[idx % numChoices.length];

    const candidateBuilders = [
      (i) => `Vale a Pena Comprar ${cap(pickSug(i))} em ${year}? Análise Sincera`,
      (i) => `Os ${pickNum(i)} Melhores Modelos de ${cap(pickSug(i))} com Ótimo Custo-Benefício`,
      (i) => `Como Escolher ${pickSug(i)} Sem Jogar Dinheiro Fora (Passo a Passo)`,
      (i) => `Comparativo Real: Qual ${pickSug(i)} Entrega Mais pelo Preço?`,
      (i) => `Cuidado Antes de Comprar ${cap(pickSug(i))}: ${pickNum(i + 1)} Erros Que Quase Todo Mundo Comete`,
      (i) => `Review Completo: Testamos ${cap(pickSug(i))} na Prática — Veja o Veredito`,
      (i) => `Quanto Custa ${cap(pickSug(i))} Hoje e Onde Encontrar Mais Barato?`,
      (i) => `Para Quem É Indicado ${cap(pickSug(i))}? Descubra se Serve para Você`,
      (i) => `Guia Definitivo de ${cap(pickSug(i))}: O Que Ninguém Te Conta Antes da Compra`,
      (i) => `Prós e Contras de ${cap(pickSug(i))}: A Verdade Sem Enrolação`,
      (i) => `Checklist Essencial: O Que Avaliar em ${cap(pickSug(i))} Antes de Fechar Pedido`,
      (i) => `É Bom Mesmo ou Puro Marketing? Raio-X de ${cap(pickSug(i))}`,
      (i) => `Dicas Práticas para Aproveitar ${cap(pickSug(i))} por Muito Mais Tempo`,
      (i) => `Alternativas a ${cap(pickSug(i))}: Opções Econômicas Que Surpreendem`,
      (i) => `Iniciante em ${cap(pickSug(i))}? Comece por Este Roteiro Simples`,
      (i) => `Tendências de ${cap(pickSug(i))} em ${year}: O Que Mudou nos Novos Modelos`,
      (i) => `Manutenção de ${cap(pickSug(i))}: Cuidados Simples Que Evitam Prejuízo`,
      (i) => `Perguntas Frequentes Sobre ${cap(pickSug(i))} Respondidas por Especialistas`,
      (i) => `${pickNum(i)} Recursos Indispensáveis que Todo Bom ${pickSug(i)} Precisa Ter`,
      (i) => `Veredito Final: Qual ${pickSug(i)} Vale Mais a Pena Comprar Hoje?`,
      (i) => `O Segredo para Acertar na Escolha de ${cap(pickSug(i))} Sem Depender de Vendedor`,
      (i) => `Barato vs Premium em ${cap(pickSug(i))}: Onde Realmente Compensa Investir?`,
      (i) => `Mitos e Verdades Sobre ${cap(pickSug(i))} que Você Precisa Saber`,
      (i) => `Por Que Tanta Gente Troca de ${cap(pickSug(i))} Depois de Poucos Meses?`,
      (i) => `Ranking Atualizado: Top ${pickNum(i)} Destaques em ${cap(pickSug(i))}`,
      (i) => `Antes e Depois: O Impacto Real de Usar um Bom ${pickSug(i)}`,
      (i) => `Guia Rápido de Compra: ${cap(pickSug(i))} Bom e Barato Existe?`,
      (i) => `Como Economizar na Compra de ${cap(pickSug(i))} Sem Abrir Mão da Qualidade`,
      (i) => `Sinais Claros de que Está na Hora de Trocar Seu ${cap(pickSug(i))}`,
      (i) => `O Que Fazer Depois de Comprar ${cap(pickSug(i))}: Primeiros Ajustes`,
      (i) => `Avaliação Técnica: O Que Diferencia um ${cap(pickSug(i))} Comum de um Profissional`,
      (i) => `Erros de Uso que Reduzem a Vida Útil de ${cap(pickSug(i))}`,
      (i) => `Vale Esperar Promoção para Comprar ${cap(pickSug(i))} em ${year}?`,
      (i) => `Manual Descomplicado de ${cap(pickSug(i))} para Quem Tem Pressa`,
      (i) => `Qual Marca de ${cap(pickSug(i))} Tem Melhor Assistência e Garantia?`,
      (i) => `Pequenos Detalhes em ${cap(pickSug(i))} Que Fazem Toda a Diferença no Uso`,
      (i) => `Testei ${cap(pickSug(i))} por 30 Dias: O Que Realmente Importa`,
      (i) => `Como Comparar Especificações de ${cap(pickSug(i))} Sem Confusão`,
      (i) => `Guia de Custo-Benefício: ${pickNum(i)} Opções de ${cap(pickSug(i))} Que Valem Cada Centavo`,
      (i) => `Tudo Que Mudou em ${cap(pickSug(i))} Nos Últimos Meses [${year}]`,
    ];

    const existingSet = new Set(existingTitles.map((t) => t.toLowerCase()));
    const ideas = [];
    const seen = new Set();
    const shuffledBuilders = shuffle(candidateBuilders);

    for (let i = 0; i < shuffledBuilders.length && ideas.length < 20; i++) {
      const title = shuffledBuilders[i](i).replace(/\s+/g, ' ').trim();
      const lower = title.toLowerCase();
      if (!seen.has(lower) && !existingSet.has(lower)) {
        seen.add(lower);
        ideas.push({ title });
      }
    }

    return jsonResponse({ success: true, ideas: ideas.slice(0, 20), source: 'google-suggest-fallback' });
  }

  // Deploy queued articles in a single atomic GitHub commit (used by Máquina Infinita / colab.js)
  if (pathname === '/api/deploy' && method === 'POST') {
    const body = await readJsonBody(request);
    const blog = typeof body.blog === 'string' ? body.blog.trim() : '';
    const articles = Array.isArray(body.articles) ? body.articles : [];

    if (!blog) {
      return jsonResponse({ error: 'Nenhum blog especificado.' }, 400);
    }

    const creds = await resolveUserCredentialsFromJwt(request, env);
    const gToken = isValidGithubToken(body.githubToken) ? body.githubToken.trim() : creds.githubToken;

    if (!gToken) {
      return jsonResponse(
        { error: 'Token do GitHub válido não encontrado. Configure seu GitHub Token em Configurações.' },
        400
      );
    }

    if (articles.length === 0) {
      return jsonResponse(
        { error: 'Nenhum artigo enviado na fila para deploy.' },
        400
      );
    }

    const { ownerRepo } = await resolveGithubOwnerAndRepo(blog, gToken);
    const result = await consolidateArticlesToGithub({
      ownerRepo,
      articles,
      token: gToken,
      branch: 'main',
    });

    if (!result.ok) {
      logEvent('error', 'deploy_articles_failed', { ownerRepo, error: result.error });
      return jsonResponse({ error: result.error || 'Falha ao enviar artigos para o GitHub.' }, 400);
    }

    logEvent('info', 'deploy_articles_success', {
      ownerRepo,
      count: result.count,
      commitSha: result.commitSha || null,
    });

    return jsonResponse({
      success: true,
      status: 'deployed',
      consolidated: true,
      count: result.count,
      commitSha: result.commitSha || null,
      ownerRepo,
    });
  }

  // Remaining legacy Node/Express routes awaiting Workers migration
  logEvent('info', 'route_not_migrated', { method, pathname });
  return jsonResponse(
    {
      error: 'Esta funcionalidade ainda está em migração para Cloudflare Workers.',
      path: pathname,
      migrated: false,
    },
    501
  );
}

const tunnelCache = new Map();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApiRequest(request, env, ctx, url);
      } catch (err) {
        logEvent('error', 'unhandled_api_error', {
          pathname: url.pathname,
          message: err instanceof Error ? err.message : String(err),
        });
        return jsonResponse({ error: 'Erro interno no servidor.' }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
