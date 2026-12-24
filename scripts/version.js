// Se corre sola en cada publicación de Vercel (npm run build): escribe version.json,
// que la app muestra arriba (versión y fecha del último release). No hay que tocarla a mano.
const fs = require("fs");
const path = require("path");
const env = process.env;
const sha = env.VERCEL_GIT_COMMIT_SHA || "";
const info = {
  v: sha ? sha.slice(0, 7) : "local",
  at: new Date().toISOString(),
  env: env.VERCEL_ENV || "local",
  ref: env.VERCEL_GIT_COMMIT_REF || "",
  msg: (env.VERCEL_GIT_COMMIT_MESSAGE || "").split("\n")[0].slice(0, 160)
};
fs.writeFileSync(path.join(__dirname, "..", "version.json"), JSON.stringify(info));
console.log("version.json:", info.v, info.at, info.env);
