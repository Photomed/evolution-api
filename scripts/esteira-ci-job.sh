#!/usr/bin/env bash
# Validation commands shared by GitHub Actions and the manual CI runner.
set -euo pipefail

case "${1:-}" in
  ci)
    package_manager="$(node scripts/detect-package-manager.mjs --name)"
    # Validate maturity manifest
    node scripts/check-maturity.mjs
    # Validate agent model matrix
    node scripts/check-agent-model-matrix.mjs
    # Validate scripts
    set -euo pipefail
    export NEXT_PUBLIC_SUPABASE_URL="${NEXT_PUBLIC_SUPABASE_URL:-https://example.supabase.co}"
    export NEXT_PUBLIC_SUPABASE_ANON_KEY="${NEXT_PUBLIC_SUPABASE_ANON_KEY:-ci-anon-key}"
    export SUPABASE_URL="${SUPABASE_URL:-$NEXT_PUBLIC_SUPABASE_URL}"
    export SUPABASE_ANON_KEY="${SUPABASE_ANON_KEY:-$NEXT_PUBLIC_SUPABASE_ANON_KEY}"
    export VITE_SUPABASE_URL="${VITE_SUPABASE_URL:-$NEXT_PUBLIC_SUPABASE_URL}"
    export VITE_SUPABASE_ANON_KEY="${VITE_SUPABASE_ANON_KEY:-$NEXT_PUBLIC_SUPABASE_ANON_KEY}"
    required_scripts="$(node scripts/check-maturity.mjs --print-required-scripts)"

    has_script() {
      node -e "const scripts=require('./package.json').scripts||{}; process.exit(scripts[process.argv[1]] ? 0 : 1)" "$1"
    }

    script_cmd() {
      node -e "const scripts=require('./package.json').scripts||{}; let cmd=scripts[process.argv[1]] || ''; const m=cmd.match(/^(npm|pnpm|yarn|bun) run ([^ ]+)/); if (m && scripts[m[2]]) cmd += '\n' + scripts[m[2]]; console.log(cmd)" "$1"
    }

    run_script() {
      case "$package_manager" in
        bun) bun run "$1" ;;
        pnpm) pnpm run "$1" ;;
        yarn) yarn run "$1" ;;
        npm) npm run "$1" ;;
      esac
    }

    has_test_files() {
      find . \
        \( -path './node_modules' -o -path './.next' -o -path './dist' -o -path './coverage' \) -prune -o \
        -type f \( -name '*.test.*' -o -name '*.spec.*' \) -print -quit | grep -q .
    }

    has_test_files_for_script() {
      local cmd="$1"
      if [[ "$cmd" == *"test:unit"* || "$cmd" == *"src/lib"* ]]; then
        find src/lib -type f -name '*.test.ts' -print -quit 2>/dev/null | grep -q .
        return
      fi
      has_test_files
    }

    for script in $required_scripts; do
      if has_script "$script"; then
        cmd="$(script_cmd "$script")"
        if [[ "$script" == "test" && "$cmd" == *"node --import tsx --test"* && "$cmd" == *"src/lib"* ]]; then
          mapfile -t test_files < <(find src/lib -type f -name '*.test.ts' 2>/dev/null || true)
          if [[ "${#test_files[@]}" -eq 0 ]]; then
            echo "Skipping test: node --test glob has no src/lib/*.test.ts target."
          else
            node --import tsx --test "${test_files[@]}"
          fi
          continue
        fi
        if [[ "$script" == "test" ]] && ! has_test_files_for_script "$cmd"; then
          echo "Skipping test: script exists but no matching test files were found."
          continue
        fi
        echo "Running $script"
        run_script "$script"
      else
        echo "Missing required script after maturity validation: $script"
        exit 1
      fi
    done
    ;;
  jurisprudencia-frontend)
    # Testes unitários da jurisprudência
    npm run test:jurisprudencia
    # Fluxo de jurisprudência no navegador
    npm run test:e2e:jurisprudencia
    ;;
  jurisprudencia-ratio-api)
    # Testes do Ratio
    cd services/ratio-api && PYTHONPATH=. python -m unittest discover -s tests -v
    ;;
  private-rag-api)
    # Testes de extração e contratos do RAG privado
    cd services/private-rag-api && PYTHONPATH=. python -m unittest discover -s tests -v
    ;;
  jurisprudencia-edge)
    # Resumable process memory contracts
    deno check --no-lock --node-modules-dir=none supabase/functions/process-case-map-dialectic/index.ts
    deno test --no-lock --node-modules-dir=none supabase/functions/_shared/tests/case-map-dialectic_test.ts
    deno check --no-lock --node-modules-dir=none supabase/functions/process-case-document-memory/index.ts supabase/functions/cleanup-stuck-jobs/index.ts
    deno test --no-lock --node-modules-dir=none --allow-env supabase/functions/_shared/tests/document-memory-analysis_test.ts supabase/functions/_shared/tests/document-memory-resume_test.ts supabase/functions/_shared/tests/case-memory-context_test.ts
    deno test --no-lock --node-modules-dir=none --allow-env supabase/functions/_shared/tests/document-memory-http_test.ts
    deno test --no-lock --node-modules-dir=none --allow-env supabase/functions/_shared/tests/document-memory-continuation_test.ts supabase/functions/_shared/tests/document-memory-retry-http_test.ts supabase/functions/_shared/tests/document-memory-schemas_test.ts
    # Verificar Edge Functions
    npm run check:edge:jurisprudencia
    # Verificar geração documental Edge
    npm run check:edge:document-generation
    # Compatibilidade OpenAI e diagnóstico de geração por seções
    deno test --no-lock --node-modules-dir=none --allow-env supabase/functions/_shared/tests/openai-chat-completions_test.ts supabase/functions/_shared/tests/openai-editor-orchestrator_test.ts
    # Geração sem pesquisa automática e retomada congelada
    deno test --no-lock --node-modules-dir=none --allow-env --allow-read=supabase/functions supabase/functions/process-document-job/jurisprudencia-generation_test.ts supabase/functions/process-document-job/long-document-context_test.ts
    # Memória congelada compartilhada com revisão e reparo
    deno test --no-lock --node-modules-dir=none --allow-env supabase/functions/_shared/tests/case-memory-review_test.ts supabase/functions/_shared/tests/review-loop_test.ts
    # Exportação DOCX e regressão real QA51
    deno test --no-lock --node-modules-dir=none --allow-env --allow-read=supabase/functions/_shared/tests/fixtures supabase/functions/export-document/handler_test.ts supabase/functions/_shared/tests/chat-citations_test.ts supabase/functions/_shared/tests/anonymizer_test.ts supabase/functions/_shared/tests/rag-extract_test.ts supabase/functions/_shared/tests/intake-preflight_test.ts
    # Testes da Edge Function
    npm run test:edge:jurisprudencia
    # Consulta de legislação no Planalto (função, catálogo e páginas gravadas)
    npm run check:edge:legislacao
    npm run test:edge:legislacao
    # Verificar contrato da Edge Function Thesia Central
    deno check --no-lock --node-modules-dir=none supabase/functions/thesia-central/index.ts
    deno test --no-lock --node-modules-dir=none --allow-env=ALLOWED_ORIGINS --allow-net=deno.land,esm.sh supabase/functions/thesia-central/index_test.ts
    deno check --no-lock --node-modules-dir=none supabase/functions/thesia-ttv/index.ts
    deno test --no-lock --node-modules-dir=none --allow-env=ALLOWED_ORIGINS --allow-net=deno.land,esm.sh supabase/functions/thesia-ttv/index_test.ts
    # Verificar conferência jurídica de peças protegidas
    deno check --no-lock --node-modules-dir=none supabase/functions/review-document-legal-authority/index.ts
    deno test --no-lock --node-modules-dir=none --allow-env --allow-read=supabase/functions supabase/functions/_shared/tests/reply-legal-authority-http_test.ts
    deno test --no-lock --node-modules-dir=none supabase/functions/_shared/tests/reply-authority-check_test.ts supabase/functions/_shared/tests/case-simulation-authority_test.ts
    # Verificar prazo e retomada do julgamento virtual
    deno check --no-lock --node-modules-dir=none supabase/functions/case-simulation/index.ts
    deno test --no-lock --node-modules-dir=none --import-map=scripts/jurisprudencia-test-import-map.json --allow-env --allow-net=deno.land,esm.sh supabase/functions/_shared/tests/case-simulation-timeout-http_test.ts supabase/functions/_shared/tests/case-simulation-contract_test.ts
    # Verificar contrato e CORS do catálogo de modelos
    npm run test:edge:models
    # Verificar proteção da ingestão e retenção dos originais
    deno check --no-lock --node-modules-dir=none supabase/functions/upload-case-document/index.ts supabase/functions/ingest-case-document/index.ts supabase/functions/rag-ingest/index.ts supabase/functions/rag-cleanup/index.ts supabase/functions/delete-rag-document/index.ts
    deno test --no-lock --node-modules-dir=none --allow-env --allow-read=supabase/functions supabase/functions/_shared/tests/privacy-ingestion_test.ts supabase/functions/_shared/tests/privacy-ingestion-http_test.ts supabase/functions/_shared/tests/protected-retention-http_test.ts supabase/functions/_shared/tests/browser-case-import-http_test.ts
    ;;
  *)
    echo "Job de CI desconhecido: ${1:-}" >&2
    exit 2
    ;;
esac
