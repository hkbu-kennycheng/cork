#!/usr/bin/env bash
#
# profile-x32-memory.sh — Track VA fragmentation and RSS for a Cork process on
# the x32 (ILP32) ABI (Phase 5.3).
#
# The x32 ABI exposes roughly 2–3 GiB of user virtual address space rather than
# 47 bits, so long-running processes can exhaust VA long before they exhaust
# physical memory, and mmap-heavy workloads fragment that small window in ways
# that only surface under sustained load. This script samples the target
# process's /proc/<pid>/maps plus VmSize/VmRSS and reports the numbers needed to
# spot that fragmentation early.
#
# Usage:
#   scripts/profile-x32-memory.sh --pid <pid> [--interval SEC] [--duration SEC] [--json FILE]
#   scripts/profile-x32-memory.sh -- <command> [args...]      # launch & profile
#
# Output columns:
#   t_s      sample time (s since start)
#   VmSize   total virtual size (kB)
#   VmRSS    resident set size (kB)
#   regions  number of distinct VMAs in /proc/<pid>/maps
#   gaps     number of "holes" between mapped regions inside the heap/mmap arena
#   frag%    largest-single-region size / total mapped size, inverted (%)
#   max_kb   size of the largest mapped region (kB)
#
# These are printed as a table and, with --json, also written as a JSON array so
# the CI can diff runs across time.
#
set -euo pipefail

PID=""
INTERVAL=1
DURATION=0        # 0 = run until the process exits / Ctrl-C
JSON_FILE=""
CMD=()

log()  { printf '\033[1;34m[mem]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[mem] error:\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pid)      PID="$2"; shift 2 ;;
    --pid=*)    PID="${1#*=}"; shift ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --interval=*) INTERVAL="${1#*=}"; shift ;;
    --duration) DURATION="$2"; shift 2 ;;
    --duration=*) DURATION="${1#*=}"; shift ;;
    --json)     JSON_FILE="$2"; shift 2 ;;
    --json=*)   JSON_FILE="${1#*=}"; shift ;;
    --)         shift; CMD=("$@"); break ;;
    -h|--help)  sed -n '2,30p' "$0"; exit 0 ;;
    *)          die "unknown argument: $1" ;;
  esac
done

if [[ -z "${PID}" && ${#CMD[@]} -eq 0 ]]; then
  die "supply --pid <pid> or a command after --"
fi

command -v awk >/dev/null 2>&1 || die "awk is required"

# --- Optional: launch the command and profile it -----------------------------
if [[ -z "${PID}" ]]; then
  log "Launching: ${CMD[*]}"
  "${CMD[@]}" &
  PID=$!
  LAUNCHED=1
else
  LAUNCHED=0
fi

[[ -d "/proc/${PID}" ]] || die "process ${PID} not found"

# --- Helpers ----------------------------------------------------------------
rss_field() {
  # $1 = VmSize | VmRSS ; prints integer kB or 0
  awk -v f="$1" '$1==f":" {print $2; found=1} END{if(!found) print 0}' \
    "/proc/${PID}/status" 2>/dev/null || echo 0
}

# Produce one line: regions, gaps, total_kb, max_kb, largest_ratio_pct
maps_stats() {
  local maps="/proc/${PID}/maps"
  [[ -r "${maps}" ]] || { echo "0 0 0 0 0"; return; }
  awk '
    BEGIN { n=0; total=0; max=0; prev_end=-1; gaps=0 }
    {
      split($1, r, "-")
      start = strtonum("0x" r[1])
      end   = strtonum("0x" r[2])
      size  = end - start
      n++
      total += size
      if (size > max) max = size
      # Count gaps larger than 1 MiB between consecutive regions (fragmentation).
      if (prev_end >= 0 && start > prev_end) {
        gap = start - prev_end
        if (gap > 1048576) gaps++
      }
      if (end > prev_end) prev_end = end
    }
    END {
      kb = total / 1024
      maxkb = max / 1024
      ratio = (total > 0) ? (100.0 * max / total) : 0
      printf "%d %d %d %d %.1f\n", n, gaps, kb, maxkb, ratio
    }' "${maps}"
}

# --- Sampling loop -----------------------------------------------------------
declare -a ROWS=()
t0=$(date +%s.%N)

printf '%-8s %12s %12s %10s %8s %10s %10s\n' \
  "t_s" "VmSize(kB)" "VmRSS(kB)" "regions" "gaps" "max(kB)" "largest%"
printf '%s\n' "--------------------------------------------------------------------------------"

sample() {
  local now elapsed vmsize rss stats regions gaps total maxkb ratio
  now=$(date +%s.%N)
  elapsed=$(awk -v a="${t0}" -v b="${now}" 'BEGIN{printf "%.1f", b-a}')
  vmsize=$(rss_field "VmSize")
  rss=$(rss_field "VmRSS")
  stats=$(maps_stats)
  read -r regions gaps total maxkb ratio <<<"${stats}"
  printf '%-8s %12s %12s %10s %8s %10s %10s\n' \
    "${elapsed}" "${vmsize}" "${rss}" "${regions}" "${gaps}" "${maxkb}" "${ratio}"
  if [[ -n "${JSON_FILE}" ]]; then
    ROWS+=("{\"t\":${elapsed},\"vmSizeKb\":${vmsize},\"vmRssKb\":${rss},\"regions\":${regions},\"gaps\":${gaps},\"maxRegionKb\":${maxkb},\"largestRatioPct\":${ratio}}")
  fi
}

cleanup() {
  if [[ -n "${JSON_FILE}" && ${#ROWS[@]} -gt 0 ]]; then
    {
      printf '{\n  "pid": %s,\n  "interval": %s,\n  "samples": [\n' "${PID}" "${INTERVAL}"
      printf '    %s' "${ROWS[0]}"
      for ((i=1; i<${#ROWS[@]}; i++)); do printf ',\n    %s' "${ROWS[i]}"; done
      printf '\n  ]\n}\n'
    } > "${JSON_FILE}"
    log "wrote ${JSON_FILE}"
  fi
}
trap cleanup EXIT

start_t=$(date +%s)
while kill -0 "${PID}" 2>/dev/null; do
  sample
  sleep "${INTERVAL}"
  if [[ "${DURATION}" -gt 0 ]]; then
    now=$(date +%s)
    (( now - start_t >= DURATION )) && break
  fi
done

# Final sample just before the process is reaped (best-effort).
sample || true

if [[ "${LAUNCHED}" -eq 1 ]]; then
  wait "${PID}" 2>/dev/null || true
  log "profiled process exited (pid ${PID})"
fi
