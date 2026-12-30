# Painel de fechamento

Na Vercel, em Settings > Environment Variables, crie:

- TURSO_DATABASE_URL: endereço libsql do banco
- TURSO_AUTH_TOKEN: token do banco (gere um novo no Turso)
- ADMIN_USER e ADMIN_SENHA: primeiro ADM, criado enquanto não houver usuários

Depois de criar as variáveis, faça um novo deploy. Nunca coloque o token no Git.
