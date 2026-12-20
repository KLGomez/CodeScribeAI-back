"""Prueba pública de staging sin credenciales, redirecciones ni consumo de IA."""
import http.client
import json

API = "codescribe-stg-app-09f64.onrender.com"
WEB = "codescribe-stg-09f64.vercel.app"
ORIGIN = f"https://{WEB}"


def check(host, path, status, method="GET", headers=None):
    conn = http.client.HTTPSConnection(host, timeout=120)
    try:
        conn.request(method, path, headers=headers or {})
        response = conn.getresponse()
        body = response.read()
        if response.status != status:
            raise RuntimeError(f"{host}{path}: HTTP {response.status}, esperado {status}")
        return response.headers, body
    finally:
        conn.close()


def main():
    for path in ("/", "/dashboard", "/auth/callback", "/index.html", "/assets/index-DEDdBqQz.js"):
        headers, body = check(API, path, 404)
        if headers.get_content_type() != "application/json" or b'id="root"' in body:
            raise RuntimeError(f"Respuesta inesperada en Render {path}")
    print("PASS Render sin frontend")
    for path in ("/", "/dashboard", "/auth/callback", "/demo"):
        headers, body = check(WEB, path, 200)
        if b'id="root"' not in body or (path == "/auth/callback" and
                                        "no-store" not in headers.get("Cache-Control", "")):
            raise RuntimeError(f"Respuesta inesperada en Vercel {path}")
    print("PASS Vercel y retorno sin caché")
    headers, body = check(API, "/api/ready", 200, headers={"Origin": ORIGIN})
    services = json.loads(body)["services"]
    if any(services[key] != "connected" for key in ("mongodb", "redis")):
        raise RuntimeError("Persistencia no disponible")
    if headers.get("Access-Control-Allow-Origin") != ORIGIN:
        raise RuntimeError("Origen de Vercel no permitido")
    check(API, "/api/jobs/active", 401)
    headers, _ = check(API, "/api/auth/exchange", 204, "OPTIONS", {
        "Origin": ORIGIN, "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,authorization",
    })
    if headers.get("Access-Control-Allow-Origin") != ORIGIN:
        raise RuntimeError("Intercambio de sesión bloqueado")
    print("PASS API, MongoDB, Redis, acceso protegido y CORS")


if __name__ == "__main__":
    main()
