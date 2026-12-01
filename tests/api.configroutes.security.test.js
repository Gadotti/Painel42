'use strict';

// Regressão: /api/uptime-config (GET/POST) e /api/cve-assessment (POST) só podem tocar
// arquivos dentro de public/local-*. Antes, qualquer usuário logado (inclusive viewer)
// lia configs/users.json (salt + hash) via GET /api/uptime-config?file=configs/users.json.
// Usa o sistema de arquivos REAL numa pasta temporária (realpath, junctions, escrita de verdade).

const request = require('supertest');
const fs      = require('fs');
const os      = require('os');
const path    = require('path');
const { createApp }    = require('../src/app');
const { hashPassword } = require('../src/auth');

const PASSWORD = 'senha-de-teste-123';
let ROOT, OUTSIDE, JUNCTION;
let editorToken, viewerToken;
let USERS_BEFORE;

const UPTIME = 'public/local-data-uptimes/uptime.json';
const CVE    = 'public/local-events/cve-report.json';

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const q = (f) => encodeURIComponent(f);

const uptimeBody = () => ({
  notificationHook: '',
  servicesStatus: [{ url: 'https://exemplo.invalid', name: 'Exemplo', expectedHttpRespose: '200' }],
});
const cveBody = () => ({ reportItemId: 'item-1', cveId: 'CVE-0000-0001', assessment: 'Accepted Risk' });

beforeAll(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'painel-cfgroutes-'));
  ROOT    = path.join(base, 'projeto');
  OUTSIDE = path.join(base, 'fora');

  write(path.join(ROOT, 'public/index.html'), '<!doctype html><title>SPA</title>');
  write(path.join(ROOT, UPTIME), JSON.stringify({
    lastChecked: '2026-01-01T00:00:00Z',
    servicesStatus: [{ url: 'https://exemplo.invalid', name: 'Exemplo', status: 'online' }],
  }));
  write(path.join(ROOT, CVE), JSON.stringify({
    last_scan: 'x',
    report_items: [{ id: 'item-1', cves: [{ cve_id: 'CVE-0000-0001', assessment: '' }] }],
  }));
  const { salt, hash } = hashPassword(PASSWORD);
  write(path.join(ROOT, 'configs/users.json'), JSON.stringify([
    { name: 'Ed', username: 'editor-t', role: 'editor', salt, hash },
    { name: 'Vi', username: 'viewer-t', role: 'viewer', salt, hash },
  ]));
  USERS_BEFORE = fs.readFileSync(path.join(ROOT, 'configs/users.json'), 'utf8');
  // arquivo JSON fora do projeto e junction que escapa de local-* apontando para configs/
  write(path.join(OUTSIDE, 'fora.json'), JSON.stringify({ servicesStatus: [] }));
  JUNCTION = path.join(ROOT, 'public/local-events/escape');
  fs.symlinkSync(path.join(ROOT, 'configs'), JUNCTION, 'junction');

  const app = createApp({ rootDir: ROOT, PYTHON_CMD: 'python', writeRateLimit: { windowMs: 60000, limit: 10000 } });
  global.__app = app;
  const login = async (username) =>
    (await request(app).post('/api/auth/login').send({ username, password: PASSWORD })).body.token;
  editorToken = await login('editor-t');
  viewerToken = await login('viewer-t');
});

afterAll(() => {
  try { fs.unlinkSync(JUNCTION); } catch { try { fs.rmdirSync(JUNCTION); } catch { /* ignore */ } }
});

const app = () => global.__app;
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const usersUnchanged = () => fs.readFileSync(path.join(ROOT, 'configs/users.json'), 'utf8') === USERS_BEFORE;

describe('GET /api/uptime-config — fronteira public/local-*', () => {
  test('arquivo legítimo continua sendo lido (editor e viewer)', async () => {
    for (const t of [editorToken, viewerToken]) {
      const res = await request(app()).get(`/api/uptime-config?file=${q(UPTIME)}`).set(bearer(t));
      expect(res.status).toBe(200);
      expect(res.body.servicesStatus[0].name).toBe('Exemplo');
    }
  });

  test.each([
    ['configs/users.json'],
    ['./configs/users.json'],
    ['public/local-events/../../configs/users.json'],
    ['configs\\users.json'],
    ['public/index.html'],
    ['src/app.js'],
    ['package.json'],
  ])('bloqueia %s com 403 e sem vazar salt/hash (viewer)', async (file) => {
    const res = await request(app()).get(`/api/uptime-config?file=${q(file)}`).set(bearer(viewerToken));
    expect(res.status).toBe(403);
    expect(res.text).not.toMatch(/salt|"hash"|editor-t|viewer-t/);
  });

  test.each([
    ['../fora/fora.json'],
    [path.join(os.tmpdir(), 'qualquer.json')],
    ['public/local-events/x\0.json'],
  ])('bloqueia caminho fora do projeto/absoluto/NUL: %s', async (file) => {
    const res = await request(app()).get(`/api/uptime-config?file=${q(file)}`).set(bearer(editorToken));
    expect([400, 403]).toContain(res.status);
  });

  test('bloqueia junction em local-* que aponta para configs/', async () => {
    const res = await request(app())
      .get(`/api/uptime-config?file=${q('public/local-events/escape/users.json')}`).set(bearer(viewerToken));
    expect(res.status).toBe(403);
    expect(res.text).not.toMatch(/salt|"hash"/);
  });

  test('arquivo inexistente em local-* → 404', async () => {
    const res = await request(app()).get(`/api/uptime-config?file=${q('public/local-data-uptimes/nao-existe.json')}`).set(bearer(editorToken));
    expect(res.status).toBe(404);
  });

  test('sem sessão → 401 (autenticação continua valendo)', async () => {
    const res = await request(app()).get(`/api/uptime-config?file=${q(UPTIME)}`);
    expect(res.status).toBe(401);
  });
});

describe('POST /api/uptime-config — fronteira public/local-*', () => {
  test('grava no arquivo legítimo e preserva status do monitoramento', async () => {
    const res = await request(app()).post(`/api/uptime-config?file=${q(UPTIME)}`).set(bearer(editorToken)).send(uptimeBody());
    expect(res.status).toBe(200);
    const saved = JSON.parse(fs.readFileSync(path.join(ROOT, UPTIME), 'utf8'));
    expect(saved.servicesStatus[0].status).toBe('online');
    expect(saved.lastChecked).toBe('2026-01-01T00:00:00Z');
  });

  test('ainda cria arquivo novo dentro de local-* (comportamento preservado)', async () => {
    const res = await request(app()).post(`/api/uptime-config?file=${q('public/local-data-uptimes/novo.json')}`).set(bearer(editorToken)).send(uptimeBody());
    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(ROOT, 'public/local-data-uptimes/novo.json'))).toBe(true);
  });

  test.each([
    ['configs/users.json'],
    ['configs/novo-arquivo.json'],
    ['public/index.html'],
    ['src/app.js'],
    ['public/local-events/escape/users.json'], // junction → configs/
    ['public/local-events/escape/criado-via-junction.json'],
  ])('não escreve em %s (403) e users.json permanece intacto', async (file) => {
    const res = await request(app()).post(`/api/uptime-config?file=${q(file)}`).set(bearer(editorToken)).send(uptimeBody());
    expect(res.status).toBe(403);
    expect(usersUnchanged()).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'configs/novo-arquivo.json'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'configs/criado-via-junction.json'))).toBe(false);
  });

  test('caminho fora do projeto → 400', async () => {
    const res = await request(app()).post(`/api/uptime-config?file=${q('../fora/fora.json')}`).set(bearer(editorToken)).send(uptimeBody());
    expect(res.status).toBe(400);
    expect(JSON.parse(fs.readFileSync(path.join(OUTSIDE, 'fora.json'), 'utf8'))).toEqual({ servicesStatus: [] });
  });

  test('viewer continua sem permissão de escrita (403)', async () => {
    const res = await request(app()).post(`/api/uptime-config?file=${q(UPTIME)}`).set(bearer(viewerToken)).send(uptimeBody());
    expect(res.status).toBe(403);
  });
});

describe('POST /api/cve-assessment — fronteira public/local-*', () => {
  test('grava a avaliação no relatório legítimo', async () => {
    const res = await request(app()).post(`/api/cve-assessment?file=${q(CVE)}`).set(bearer(editorToken)).send(cveBody());
    expect(res.status).toBe(200);
    const saved = JSON.parse(fs.readFileSync(path.join(ROOT, CVE), 'utf8'));
    expect(saved.report_items[0].cves[0].assessment).toBe('Accepted Risk');
  });

  test.each([
    ['configs/users.json'],
    ['public/index.html'],
    ['public/local-events/escape/users.json'], // junction → configs/
  ])('bloqueia %s (403) sem tocar no arquivo', async (file) => {
    const res = await request(app()).post(`/api/cve-assessment?file=${q(file)}`).set(bearer(editorToken)).send(cveBody());
    expect(res.status).toBe(403);
    expect(usersUnchanged()).toBe(true);
  });

  test('caminho fora do projeto → 400', async () => {
    const res = await request(app()).post(`/api/cve-assessment?file=${q('../fora/fora.json')}`).set(bearer(editorToken)).send(cveBody());
    expect(res.status).toBe(400);
  });
});
