# Despliegue — CodeScribeAI-back

Este directorio conserva únicamente [`render.yaml`](./render.yaml) para el Blueprint de despliegue en **Render Free** (modalidad `$0.00/mes`).

La **fuente única de verdad** para la orquestación completa con Docker Compose, reverse proxy TLS (`Caddyfile`), guía operativa (`DEPLOY.md`), plantilla de entorno (`.env.example`) y scripts de backup/restauración/rollback (`scripts/`) reside en el repositorio umbrella **`CodeScribeAI`**:

- Repositorio umbrella: `https://github.com/KLGomez/CodeScribeAI`
- Repositorios hermanos esperados para Docker Compose:
  - `CodeScribeAI-front` (`KLGomez/CodeScribeAI-front`)
  - `CodeScribeAI-back` (`KLGomez/CodeScribeAI-back`)
  - `CodeScribeAI-motor-ai` (`KLGomez/CodeScribeAI-motor-ai`)
