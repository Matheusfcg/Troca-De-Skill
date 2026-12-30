import { createClient } from "@libsql/client";
import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";

let db, pronto;
async function iniciar() {
  db = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  await db.batch([
    "CREATE TABLE IF NOT EXISTS usuarios (usuario TEXT PRIMARY KEY, nome TEXT NOT NULL, perfil TEXT NOT NULL, senha TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS sessoes (token TEXT PRIMARY KEY, usuario TEXT NOT NULL, expira INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS registros (tabela TEXT, chave TEXT, dados TEXT NOT NULL, PRIMARY KEY (tabela, chave))",
    "CREATE TABLE IF NOT EXISTS fechamentos (data TEXT PRIMARY KEY, linha TEXT NOT NULL, dados TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS arquivos (id INTEGER PRIMARY KEY, nome TEXT, tamanho INTEGER, dados BLOB, autor TEXT)",
    "CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY, versao INTEGER NOT NULL)",
    "INSERT OR IGNORE INTO meta VALUES (1, 0)",
  ], "write");
  const { ADMIN_USER, ADMIN_SENHA } = process.env;
  if (ADMIN_USER && ADMIN_SENHA && !(await um("SELECT 1 FROM usuarios"))) {
    await sql("INSERT OR IGNORE INTO usuarios VALUES (?, ?, 'adm', ?)", [ADMIN_USER.trim().toLowerCase(), ADMIN_USER.trim(), cifrar(ADMIN_SENHA)]);
  }
}
const sql = (s, args = []) => db.execute({ sql: s, args });
const um = async (s, args) => (await sql(s, args)).rows[0];
const sha = (t) => createHash("sha256").update(t).digest("hex");
function cifrar(senha, sal = randomBytes(16).toString("hex")) {
  return sal + ":" + scryptSync(String(senha), sal, 64).toString("hex");
}
function confere(senha, guardada) {
  return timingSafeEqual(Buffer.from(cifrar(senha, guardada.split(":")[0])), Buffer.from(guardada));
}
const versao = async () => Number((await um("SELECT versao FROM meta WHERE id = 1")).versao);
const subir = "UPDATE meta SET versao = versao + 1 WHERE id = 1";
const cookie = (v, s) => `sessao=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${s}`;

async function dados(eu) {
  const d = { eu: { nome: eu.nome, perfil: eu.perfil }, versao: await versao(), open: [], closed: [], skills: [], swaps: [], fixas: [], notes: "", template: "", fech: {}, q: {} };
  for (const r of (await sql("SELECT * FROM registros ORDER BY rowid")).rows) {
    const x = JSON.parse(r.dados);
    if (r.tabela === "chamados") {
      const c = { n: x.numero, t: x.hora, eps: x.eps, alarme: x.alarme };
      if (x.situacao === "aberto") d.open.push(c);
      else d.closed.push({ ...c, d: x.data, fim: x.fim });
    } else if (r.tabela === "skills") d.skills.push(x.nome);
    else if (r.tabela === "filas") (d.q[x.fila] ||= {})[x.categoria] = x.quantidade;
    else if (r.tabela === "fixas") d.fixas.push({ id: r.chave, r: x.campo, v: x.valor });
    else if (r.tabela === "trocas") d.swaps.push({ card: r.chave, st: x.status, logins: x.logins, lista: x.lista, origem: x.origem, destino: x.destino, mails: x.emails });
    else if (r.tabela === "config") d[r.chave === "notas" ? "notes" : "template"] = x.valor;
  }
  for (const f of (await sql("SELECT data, dados FROM fechamentos")).rows) d.fech[f.data] = JSON.parse(f.dados);
  return d;
}

export default async function handler(req, res) {
  const erro = (s, m) => res.status(s).json({ erro: m });
  try {
    res.setHeader("Cache-Control", "no-store");
    await (pronto ||= iniciar().catch((e) => { pronto = null; throw e; }));
    const rota = req.query.rota, m = req.method, c = req.body || {};
    const token = /(?:^|; )sessao=([a-f0-9]+)/.exec(req.headers.cookie || "")?.[1];

    if (rota === "inicio") return res.json({ primeiro: false, local: false });
    if (rota === "entrar" && m === "POST") {
      const u = await um("SELECT * FROM usuarios WHERE usuario = ?", [String(c.usuario || "").trim().toLowerCase()]);
      if (!u || !confere(c.senha, u.senha)) return erro(400, "Usuário ou senha incorretos.");
      const novo = randomBytes(32).toString("hex");
      await sql("INSERT INTO sessoes VALUES (?, ?, ?)", [sha(novo), u.usuario, Date.now() + 12 * 3600e3]);
      res.setHeader("Set-Cookie", cookie(novo, 12 * 3600));
      return res.json({});
    }

    const eu = token && (await um("SELECT u.usuario, u.nome, u.perfil FROM sessoes s JOIN usuarios u USING (usuario) WHERE s.token = ? AND s.expira > ?", [sha(token), Date.now()]));
    if (!eu) return erro(401, "Faça login.");

    if (rota === "sair" && m === "POST") {
      await sql("DELETE FROM sessoes WHERE token = ?", [sha(token)]);
      res.setHeader("Set-Cookie", cookie("", 0));
      return res.json({});
    }
    if (rota === "versao") return res.json({ versao: await versao() });
    if (rota === "dados") return res.json(await dados(eu));
    if (rota === "alteracoes" && m === "POST") {
      const ops = c.map((o) => o.acao === "remover"
        ? { sql: "DELETE FROM registros WHERE tabela = ? AND chave = ?", args: [o.tabela, String(o.chave)] }
        : { sql: "INSERT INTO registros VALUES (?, ?, ?) ON CONFLICT (tabela, chave) DO UPDATE SET dados = excluded.dados", args: [o.tabela, String(o.chave), JSON.stringify(o.dados)] });
      await db.batch([...ops, subir], "write");
      return res.json({ versao: await versao() });
    }
    if (rota === "fechamento" && m === "POST") {
      await db.batch([{ sql: "INSERT OR REPLACE INTO fechamentos VALUES (?, ?, ?)", args: [c.data, JSON.stringify(c.linha), JSON.stringify(c.fechamento)] }, subir], "write");
      return res.json({ versao: await versao() });
    }
    if (rota === "arquivos") {
      const id = Number(req.query.id);
      if (m === "POST") {
        const bin = Buffer.from(String(c.dados || ""), "base64");
        if (!c.nome || bin.length > 3 * 1024 * 1024) return erro(400, "Arquivo inválido ou maior que 3 MB.");
        await sql("INSERT INTO arquivos (nome, tamanho, dados, autor) VALUES (?, ?, ?, ?)", [String(c.nome).slice(0, 200), bin.length, bin, eu.nome]);
        return res.json({});
      }
      if (m === "DELETE") {
        await sql("DELETE FROM arquivos WHERE id = ?", [id]);
        return res.json({});
      }
      if (id) {
        const a = await um("SELECT nome, dados FROM arquivos WHERE id = ?", [id]);
        if (!a) return erro(404, "Arquivo não encontrado.");
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(a.nome));
        return res.end(Buffer.from(a.dados));
      }
      return res.json((await sql("SELECT id, nome, tamanho, autor FROM arquivos ORDER BY id")).rows);
    }

    if (eu.perfil !== "adm") return erro(403, "Acesso restrito ao ADM.");
    if (rota === "sql") {
      const f = await um("SELECT linha FROM fechamentos WHERE data = ?", [req.query.data]);
      if (!f) return erro(404, "Sem fechamento.");
      const l = JSON.parse(f.linha);
      const lit = (v) => (typeof v === "number" ? String(v) : "'" + String(v ?? "").replace(/'/g, "''") + "'");
      return res.json({ sql: `INSERT INTO FECHAMENTO (${Object.keys(l).join(", ")}) VALUES (${Object.values(l).map(lit).join(", ")});` });
    }
    if (rota === "usuarios") {
      if (m === "POST") {
        const u = String(c.usuario || "").trim().toLowerCase();
        if (!u || !c.nome || String(c.senha || "").length < 8) return erro(400, "Preencha tudo (senha com 8 ou mais caracteres).");
        if (await um("SELECT 1 FROM usuarios WHERE usuario = ?", [u])) return erro(400, "Esse usuário já existe.");
        await sql("INSERT INTO usuarios VALUES (?, ?, ?, ?)", [u, String(c.nome).trim(), c.perfil === "adm" ? "adm" : "analista", cifrar(c.senha)]);
        return res.json({});
      }
      if (m === "DELETE") {
        if (req.query.usuario === eu.usuario) return erro(400, "Você não pode remover a si mesmo.");
        await db.batch([{ sql: "DELETE FROM usuarios WHERE usuario = ?", args: [req.query.usuario] }, { sql: "DELETE FROM sessoes WHERE usuario = ?", args: [req.query.usuario] }], "write");
        return res.json({});
      }
      return res.json((await sql("SELECT usuario, nome, perfil FROM usuarios ORDER BY nome")).rows);
    }
    return erro(404, "Rota não encontrada.");
  } catch (e) {
    console.error(e);
    return erro(500, "Erro no servidor.");
  }
}
