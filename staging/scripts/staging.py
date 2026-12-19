"""Prueba local aislada de las imágenes finales. Solo requiere Python y Docker Compose."""
import concurrent.futures
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from http.cookies import SimpleCookie

ROOT = Path(__file__).resolve().parents[1]
PROJECT = "cscheck-" + secrets.token_hex(5)
FRONT = "http://127.0.0.1:38080"
API = "http://127.0.0.1:33001/api"
ORIGIN = "https://staging.example.test"
ENV = {k: v for k, v in os.environ.items() if k.upper() in {
    "PATH", "USERPROFILE", "HOME", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "APPDATA",
    "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMDATA", "PATHEXT", "COMSPEC", "SYSTEMDRIVE",
}}
ENV.update({
    "IMAGE_TAG": "phase4-check", "CONTAINER_PREFIX": PROJECT,
    "FRONTEND_PORT": "38080", "BACKEND_PORT": "33001", "FRONTEND_URL": ORIGIN,
    "VITE_APP_URL": ORIGIN, "API_ORIGIN": "https://api.example.test",
    "VITE_API_URL": "https://api.example.test/api",
    "VITE_GITHUB_OAUTH_URL": "https://api.example.test/api/auth/github",
    "GITHUB_CALLBACK_URL": "https://api.example.test/api/auth/github/callback",
    "NODE_ENV": "production", "ENVIRONMENT": "production", "DEMO_ENABLED": "true",
    "REQUIRE_PROD_URLS": "true", "THROTTLE_LIMIT": "200",
    "GITHUB_TOKEN_ENCRYPTION_KEY": secrets.token_hex(16),
})
for key in ("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "AI_SERVICE_SECRET", "GEMINI_API_KEY", "JWT_SECRET", "REDIS_PASSWORD"):
    ENV[key] = secrets.token_hex(32)
for key, default in (("FRONT_CONTEXT", "documentador-frontend"), ("BACK_CONTEXT", "documentador-backend"), ("MOTOR_CONTEXT", "documentador-ai-service")):
    if key in os.environ or (ROOT.parent / default).is_dir():
        ENV[key] = os.environ.get(key, "../" + default)

# Los dobles viven exclusivamente en el proceso de prueba y no se copian a las imágenes.
FIXTURE = """
from app.main import app
from app.core.github_client import RepositoryFilesResult
import app.services.analyzer as analyzer
import app.api.routes.analyze as routes
import uvicorn
from app.services.usage import current_usage, ModelCall

def files(url, token):
    from app.core.exceptions import RepoNotFoundException
    if url.endswith('/missing'):
        raise RepoNotFoundException()
    current_usage.get().commit = 'a'*40
    return RepositoryFilesResult(files={'main.py':'print(42)'}, files_analyzed=1, files_total=1, truncated=False)

async def generate(self, **kwargs):
    current_usage.get().calls.append(ModelCall(model='fixture',inputTokens=15,outputTokens=5,totalTokens=20,completed=True))
    return '## Prueba de lanzamiento', 20

analyzer.fetch_repository_files = files
analyzer.LLMService.generate_full_architecture_docs = generate
routes.public_revision = lambda url: 'a'*40
uvicorn.run(app,host='0.0.0.0',port=8000)
"""

def check(ok, message):
    if not ok:
        raise RuntimeError(message)

def request(path, token="", body=None, expected=200, method=None):
    headers = {"Origin": ORIGIN, "Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(API + path, json.dumps(body).encode() if body is not None else None, headers, method=method)
    try:
        res = urllib.request.urlopen(req, timeout=15)
    except urllib.error.HTTPError as err:
        res = err
    with res:
        check(res.status == expected, f"{path}: HTTP {res.status}, esperado {expected}")
        check(res.headers.get("X-Request-Id"), "Falta X-Request-Id")
        check(res.headers.get("Access-Control-Allow-Origin") == ORIGIN, "Origen CORS incorrecto")
        if path.endswith("/stream"):
            for line in res:
                if line.startswith(b"data:"):
                    event = json.loads(line[5:])
                    if event["status"] in ("done", "error"):
                        return event
            raise RuntimeError("SSE cerrado sin resultado")
        return json.loads(res.read() or b"{}")

# Solo en el contenedor de prueba. Passport, Redis, Mongo y la firma JWT son reales.
OAUTH_FIXTURE = """
const { OAuth2 } = require('oauth');
OAuth2.prototype.getOAuthAccessToken = function(code, params, done) {
  if (code !== 'fixture-code' || params.redirect_uri !== process.env.GITHUB_CALLBACK_URL)
    return done(new Error('Unexpected OAuth request'));
  done(null, 'fixture-token', null, {});
};
OAuth2.prototype.get = function(url, token, done) {
  if (token !== 'fixture-token') return done(new Error('Unexpected token'));
  const responses = {
    'https://api.github.com/user': {id: 91001, login: 'fixture-user', name: 'Staging'},
    'https://api.github.com/user/emails': [{email: 'fixture@example.test', primary: true, verified: true}]
  };
  if (!responses[url]) return done(new Error('Unexpected profile request'));
  done(null, JSON.stringify(responses[url]), {});
};
require('./dist/main');
"""

def oauth_start():
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None

    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(API + "/auth/github", timeout=10):
            raise RuntimeError("Falta redirección OAuth")
    except urllib.error.HTTPError as response:
        with response:
            check(response.code == 302, "Inicio OAuth fallido")
            url = urllib.parse.urlsplit(response.headers["Location"])
            check((url.scheme, url.netloc, url.path) == ("https", "github.com", "/login/oauth/authorize"),
                  "Destino OAuth incorrecto")
            query = urllib.parse.parse_qs(url.query)
            check(query["redirect_uri"] == [ENV["GITHUB_CALLBACK_URL"]], "Callback incorrecto")
            check(query["client_id"] == [ENV["GITHUB_CLIENT_ID"]], "Cliente incorrecto")
            cookie = SimpleCookie(response.headers["Set-Cookie"])["oauth_state"]
            check(cookie["secure"] and cookie["httponly"] and cookie["samesite"].lower() == "lax",
                  "Cookie OAuth insegura")
            check(cookie.value and query["state"] == [cookie.value], "Estado OAuth incorrecto")
    request("/auth/github/callback?state=invalid", expected=401)
    def callback(status):
        req = urllib.request.Request(
            API + "/auth/github/callback?code=fixture-code&state=" + cookie.value,
            headers={"Cookie": "oauth_state=" + cookie.value})
        try:
            with opener.open(req, timeout=15):
                raise RuntimeError("Respuesta OAuth inesperada")
        except urllib.error.HTTPError as response:
            with response:
                check(response.code == status, f"Callback HTTP {response.code}, esperado {status}")
                return response.headers.get("Location")
    target = urllib.parse.urlsplit(callback(302))
    check(target._replace(query="").geturl() == ORIGIN + "/auth/callback", "Destino del navegador incorrecto")
    args = urllib.parse.parse_qs(target.query)
    check(set(args) == {"code"} and len(args["code"]) == 1, "Parámetros de retorno inesperados")
    callback(401)
    data = {"code": args["code"][0]}
    session = request("/auth/exchange", body=data, expected=201)
    request("/auth/exchange", body=data, expected=401)
    check(session["user"]["username"] == "fixture-user" and not session["user"]["isDemo"],
          "Identidad de GitHub inesperada")
    request("/users/me/usage", session["token"])
    print("PASS OAuth con GitHub simulado, sesión JWT y rechazo de estado y código reutilizados")

def smoke(restart=None):
    for route in ("/", "/demo", "/privacidad", "/dashboard"):
        with urllib.request.urlopen(FRONT + route, timeout=10) as res:
            check(res.headers.get("X-Frame-Options") == "DENY", "Falta protección de iframe")
            check("https://api.example.test" in res.headers.get("Content-Security-Policy", ""), "CSP incorrecta")
            html = res.read()
            check(b'id="root"' in html and b"%VITE_" not in html, "HTML incompleto")
    check(request("/ready")["status"] == "ready", "API no disponible")
    oauth_start()
    request("/jobs/active", expected=401)
    request("/ops/summary", expected=401)
    token = request("/auth/demo", body={}, expected=201)["token"]
    other = request("/auth/demo", body={}, expected=201)["token"]
    def analyze(repo):
        return request("/repositories/analyze", token, {"repoUrl":"https://github.com/test/" + repo}, 201)["jobId"]
    job = analyze("sample")
    result = request("/jobs/" + job + "/stream", token)
    check(result["status"] == "done", "Fallo del análisis " + str(result.get("errorCode")))
    doc = "/documentation/" + result["documentationId"]
    check("Prueba de lanzamiento" in request(doc, token)["content"], "Documento inesperado")
    request(doc, other, expected=403)
    request("/jobs/" + job, other, expected=403)
    check(analyze("sample") == job, "No se reutilizó el resultado")
    usage = request("/users/me/usage", token)
    check(usage["totalTokens"] == 20 and usage["used"] == 1, "Consumo inválido")
    if restart:
        restart()
        check(request("/users/me/usage", token) == usage, "Consumo alterado al reiniciar")
        check("Prueba de lanzamiento" in request(doc, token)["content"], "Documento perdido")
        check(analyze("sample") == job, "Caché perdida al reiniciar")
        print("PASS sesión, documento, cuota y caché tras reiniciar la API")
    failed = request("/jobs/" + analyze("missing") + "/stream", token)
    check(failed.get("errorCode") == "REPO_NOT_FOUND", "Error de repositorio incorrecto")
    request(doc, token, method="DELETE")
    check(request("/users/me/usage", token)["used"] == 0, "No se liberó el cupo")
    check(request("/users/me", other, method="DELETE")["success"], "Fallo al eliminar cuenta temporal")
    request("/jobs/active", other, expected=401)
    print("PASS SPA, cabeceras, sesiones demo, cola, SSE, aislamiento, caché, consumo y borrado")
    def measure(_):
        start = time.monotonic()
        check(request("/ready")["status"] == "ready", "Error durante carga")
        return (time.monotonic() - start)*1000
    with concurrent.futures.ThreadPoolExecutor(5) as pool:
        values = sorted(pool.map(measure, range(40)))
    print(f"PASS /ready n=40 concurrencia=5 p50={values[19]:.0f}ms p95={values[37]:.0f}ms")

def backup(directory):
    ps = ["pwsh", "-NoProfile", "-File"] if os.name == "nt" else ["bash"]
    ext = ".ps1" if os.name == "nt" else ".sh"
    env = dict(ENV, MONGO_CONTAINER=PROJECT+"-mongo", BACKUP_BASE_DIR=str(directory))
    def run(name, *args, success=True):
        result = subprocess.run([*ps, str(ROOT/"scripts"/(name+ext)), *args], env=env,
                                capture_output=True, text=True, errors="replace", timeout=90)
        if (result.returncode == 0) != success:
            raise RuntimeError(name + ": " + result.stderr[-600:])
        return result.stdout
    run("backup-mongo")
    archive, = directory.glob("*/*.archive.gz")
    output = run("restore-mongo-test", str(archive))
    check("users" in output and "jobs" in output, "Restauración incompleta")
    with archive.open("ab") as f:
        f.write(b"test")
    run("restore-mongo-test", str(archive), success=False)
    print("PASS respaldo, restauración y rechazo de copia alterada")

def main():
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--skip-build", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix=PROJECT) as temp:
        directory = Path(temp)
        empty = directory / "empty.env"
        empty.touch()
        override = directory / "staging.yml"
        override.write_text("""services:
  mongo:
    ports: !reset []
  redis:
    ports: !reset []
  ai-service:
    command: """ + json.dumps(["python", "-c", FIXTURE]) + """
  backend:
    command: """ + json.dumps(["node", "-e", OAUTH_FIXTURE]) + "\n", encoding="utf8")
        def compose(*options):
            subprocess.run(["docker", "compose", "--parallel", "1", "-p", PROJECT, "--env-file", str(empty),
                            "-f", str(ROOT / "docker-compose.yml"), "-f", str(override), *options],
                           env=ENV, cwd=ROOT, check=True)
        compose("config", "--quiet")
        if not args.skip_build:
            compose("build")
        try:
            compose("up", "--no-build", "-d", "--wait", "--wait-timeout", "180")
            def restart_backend():
                compose("up", "--no-build", "--no-deps", "--force-recreate", "-d",
                        "--wait", "--wait-timeout", "180", "backend")
            smoke(restart_backend)
            backup(directory)
            print("PASS staging local")
        finally:
            compose("down", "-v", "--timeout", "5")

if __name__ == "__main__":
    main()

