#!/usr/bin/env bash
# Device Monitor Linux collector. A standalone enrollment supplies config beside this script.
DIR="$(cd "$(dirname "$0")" && pwd)"
CONFIG="${DM_CONFIG:-$DIR/config}"   # the server package keeps it in /etc/device-monitor
[ "$DM_REPORT_PIPE" != 1 ] && [ -f "$CONFIG" ] && . "$CONFIG"
INTERVAL="${INTERVAL:-2}"
if [ "$DM_REPORT_PIPE" != 1 ]; then
  [[ "$HUB" == https://* && -n "$DEVICE_ID" && "$TOKEN" =~ ^[A-Za-z0-9_-]{43}$ ]] || { echo 'Re-enroll with an HTTPS agent invitation' >&2; exit 1; }
fi
HUB="${HUB%/}"

ID="$(cat /etc/machine-id 2>/dev/null || cat /var/lib/dbus/machine-id 2>/dev/null || hostname)"
HOST="$(hostname)"
OS="$( . /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-Linux}")"
PVE="$(pveversion 2>/dev/null | sed -n 's#^pve-manager/\([0-9.]*\).*#\1#p')"
[ -n "$PVE" ] && OS="Proxmox VE $PVE"
CPU_NAME="$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2 | sed 's/^ *//')"
[ -z "$CPU_NAME" ] && CPU_NAME="$(lscpu 2>/dev/null | awk -F: '/^Model name/ { sub(/^ +/, "", $2); print $2; exit }')"  # ARM
[ -z "$CPU_NAME" ] && CPU_NAME="$(tr -d '\0' < /proc/device-tree/model 2>/dev/null)"
# Old ARM kernels (e.g. Synology NAS): "Processor" / "Hardware" fields instead of "model name".
# Raspberry Pi: only a "Model" field, and no /proc/device-tree/model inside containers.
[ -z "$CPU_NAME" ] && CPU_NAME="$(sed -n 's/^Model[[:space:]]*:[[:space:]]*//p' /proc/cpuinfo | head -1)"
[ -z "$CPU_NAME" ] && CPU_NAME="$(sed -n 's/^Processor[[:space:]]*:[[:space:]]*//p' /proc/cpuinfo | head -1)"
HW_NAME="$(sed -n 's/^Hardware[[:space:]]*:[[:space:]]*//p' /proc/cpuinfo | head -1)"
[ -n "$HW_NAME" ] && case "$CPU_NAME" in *"$HW_NAME"*) ;; *) CPU_NAME="$CPU_NAME ($HW_NAME)" ;; esac
case "$CPU_NAME" in Neoverse-V2) CPU_NAME="NVIDIA Grace (Neoverse-V2)" ;; esac
MODEL="$(cat /sys/devices/virtual/dmi/id/product_name 2>/dev/null)"
case "$MODEL" in ""|*"To be filled"*|"System Product Name") ;; *) OS="$OS · $MODEL" ;; esac
THREADS="$(grep -c ^processor /proc/cpuinfo)"; [ "${THREADS:-0}" -gt 0 ] || THREADS="$(nproc 2>/dev/null || echo 1)"
case "$(cat /sys/class/dmi/id/chassis_type 2>/dev/null)" in 8|9|10|11|14|30|31|32) FORM=laptop ;; *) FORM=desktop ;; esac
esc() { printf '%s' "$1" | tr -d '"\\' | tr -d '[:cntrl:]'; }  # strip chars that would break JSON
num() { [[ "$1" =~ ^-?[0-9]+(\.[0-9]+)?$ ]] && echo "$1" || echo null; }
trim() { local s="$1"; s="${s#"${s%%[![:space:]]*}"}"; printf '%s' "${s%"${s##*[![:space:]]}"}"; }

read_cpu() { awk '/^cpu/ { idle=$5+$6; t=0; for(i=2;i<=NF;i++) t+=$i; print $1, idle, t }' /proc/stat; }
# Bridges, veths and tunnels repeat a NIC's traffic, so count interfaces with a backing device.
# A container has none of those: count everything but loopback there.
read_net() {
  local dev nics=""
  for dev in /sys/class/net/*/device; do [ -e "$dev" ] && { dev="${dev%/device}"; nics="$nics ${dev##*/}"; }; done
  awk -F'[: ]+' -v nics="$nics" 'BEGIN { n=split(nics, a, " "); for (i=1; i<=n; i++) want[a[i]]=1 }
    NR>2 { sub(/^ +/, ""); if ($1!="lo" && (!n || $1 in want)) { rx+=$2; tx+=$10 } } END { print rx+0, tx+0 }' /proc/net/dev
}
read_disk() { awk '$3 ~ /^(sd[a-z]+|nvme[0-9]+n[0-9]+|vd[a-z]+|mmcblk[0-9]+)$/ { r+=$6; w+=$10 } END { print r*512, w*512 }' /proc/diskstats; }

cpu_temp() {
  for h in /sys/class/hwmon/hwmon*; do
    case "$(cat "$h/name" 2>/dev/null)" in coretemp|k10temp|zenpower|cpu_thermal|soc_thermal)
      [ -f "$h/temp1_input" ] && { awk '{ printf "%.1f", $1/1000 }' "$h/temp1_input"; return; } ;;
    esac
  done
  # Marvell Armada XP/370 SoC (e.g. Synology): the driver name sits on the device node and the value is whole degrees C.
  for h in /sys/class/hwmon/hwmon*/device; do
    [ "$(cat "$h/name" 2>/dev/null)" = axp-hwmon ] && [ -r "$h/temp1_input" ] && { awk '{ printf "%.1f", ($1 > 1000 ? $1/1000 : $1) }' "$h/temp1_input"; return; }
  done
  # Fall back to the hottest CPU/ACPI thermal zone.
  local max=""
  for z in /sys/class/thermal/thermal_zone*; do
    case "$(cat "$z/type" 2>/dev/null)" in x86_pkg_temp|cpu*|soc*|acpitz)
      t=$(cat "$z/temp" 2>/dev/null); [ -n "$t" ] && { [ -z "$max" ] || [ "$t" -gt "$max" ]; } && max=$t ;;
    esac
  done
  [ -n "$max" ] && awk -v t="$max" 'BEGIN { printf "%.1f", t/1000 }' || echo null
}

# CPU power: NVIDIA Grace power meters (instantaneous, microwatts), else Intel/AMD RAPL energy
# counters (microjoules; often root-only, in which case the hub estimates CPU power from load).
grace_power() {
  for h in /sys/class/hwmon/hwmon*; do
    [ "$(cat "$h/name" 2>/dev/null)" = power_meter ] || continue
    case "$(cat "$h/power1_oem_info" 2>/dev/null)" in "Grace Power Socket"*) cat "$h/power1_average" 2>/dev/null ;; esac
  done | awk '{ s+=$1; n++ } END { if (n) printf "%.1f", s/1e6 }'
}
# Proxmox guests live on block storage that isn't mounted, so df can't see it. pvesm is slow and
# can stall on a dead storage, so it runs on a timeout and only every 15th report.
pve_storage() {
  timeout 5 pvesm status 2>/dev/null | awk 'NR>1 && $3=="active" && $2 ~ /^(lvmthin|lvm|zfspool|btrfs)$/ && $4>0 {
    gsub(/"/, "", $1); printf "%s{\"name\":\"%s\",\"total\":%.0f,\"used\":%.0f}", (n++?",":""), $1, $4*1024, $5*1024 }'
}
read_rapl() {
  for z in /sys/class/powercap/intel-rapl:[0-9]; do [ -r "$z/energy_uj" ] && echo "$(cat "$z/energy_uj") $(cat "$z/max_energy_range_uj" 2>/dev/null || echo 0)"; done
}
cpu_power() {
  local g; g="$(grace_power)"; [ -n "$g" ] && { echo "$g"; return; }
  [ -n "$PREV_RAPL" ] && [ -n "$CUR_RAPL" ] && paste -d' ' <(echo "$PREV_RAPL") <(echo "$CUR_RAPL") | awk -v s="$SEC" '
    { d=$3-$1; if (d<0) d+=$4; t+=d } END { if (s>0 && NR) printf "%.1f", t/1e6/s }'
}
PREV_RAPL="$(read_rapl)"

# AI models loaded (Ollama, LM Studio, ComfyUI, vLLM, llama.cpp...), checked every 5th report.
# Python runs isolated (-I): nothing is imported from the working directory or PYTHON* variables.
PY3="$(command -v python3)"
read -r -d '' AI_PY <<'PY'
import json, os, re, subprocess, urllib.request
def get(url):
    try:
        with urllib.request.urlopen(url, timeout=1.5) as r: return json.load(r)
    except Exception: return None
def run(args):
    try: return subprocess.run(args, capture_output=True, text=True, timeout=6).stdout
    except Exception: return ''
def cmdline(pid):
    try:
        with open('/proc/%d/cmdline' % pid, 'rb') as f: return [a.decode('utf-8', 'replace') for a in f.read().split(b'\0') if a]
    except Exception: return []
def arg(argv, *names):
    for i, a in enumerate(argv):
        for n in names:
            if a == n and i + 1 < len(argv): return argv[i + 1]
            if a.startswith(n + '='): return a.split('=', 1)[1]
    return None
def comfy(port, home, mem):
    # ComfyUI doesn't list what it holds in memory; use the loaders of the last workflow it ran.
    models, root = [], os.path.join(home, 'models') if home else ''
    for item in (get('http://127.0.0.1:%s/history?max_items=1' % port) or {}).values():
        prompt = item.get('prompt') or []
        for node in (prompt[2] if len(prompt) > 2 and isinstance(prompt[2], dict) else {}).values():
            if 'Loader' not in str(node.get('class_type', '')): continue
            for k, v in (node.get('inputs') or {}).items():
                if k.endswith('_name') and isinstance(v, str) and v not in [m['name'] for m in models]:
                    size = None
                    for sub in (os.listdir(root) if root and os.path.isdir(root) else []):
                        f = os.path.join(root, sub, v)
                        if os.path.isfile(f): size = os.path.getsize(f); break
                    models.append({'name': v, 'size': size, 'kind': k[:-5]})
    return {'app': 'ComfyUI', 'mem': mem, 'models': models}
gpu = {}
for line in run(['nvidia-smi', '--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits']).splitlines():
    p = [x.strip() for x in line.split(',')]
    if len(p) == 2 and p[0].isdigit() and re.match(r'^\d+(\.\d+)?$', p[1]): gpu[int(p[0])] = gpu.get(int(p[0]), 0) + int(float(p[1]) * 1048576)
groups = []
j = get('http://127.0.0.1:11434/api/ps')
if j and j.get('models'):
    groups.append({'app': 'Ollama', 'mem': sum(m.get('size_vram') or 0 for m in j['models']) or None,
                   'models': [{'name': m.get('name'), 'size': m.get('size')} for m in j['models']]})
lms = os.path.expanduser('~/.lmstudio/bin/lms')
if os.path.exists(lms) and [p for p in run(['pgrep', '-f', 'llmster|LM Studio|lmstudio']).split() if p.isdigit() and int(p) not in (os.getpid(), os.getppid())]:
    try: arr = json.loads(run([lms, 'ps', '--json']) or '[]')
    except Exception: arr = []
    if arr:
        mem = sum(m for pid, m in gpu.items() if re.search('lmstudio|llmster', ' '.join(cmdline(pid)).lower())) or None
        groups.append({'app': 'LM Studio', 'mem': mem,
                       'models': [{'name': m.get('displayName') or m.get('identifier') or m.get('modelKey'), 'size': m.get('sizeBytes')} for m in arr]})
for pid, used in sorted(gpu.items(), key=lambda x: -x[1]):
    argv = cmdline(pid); c = ' '.join(argv).lower()
    if not argv or used < 256 * 1048576 or re.search('ollama|lmstudio|llmster', c): continue
    try: home = os.readlink('/proc/%d/cwd' % pid)
    except Exception: home = ''
    if 'comfy' in c or 'comfy' in home.lower():
        groups.append(comfy(arg(argv, '--port') or '8188', home, used)); continue
    app = 'vLLM' if 'vllm' in c else 'SGLang' if 'sglang' in c else 'llama.cpp' if 'llama-server' in c else os.path.basename(argv[0])
    m = arg(argv, '--model', '-m', '--model-path')
    if not m and 'serve' in argv:
        i = argv.index('serve'); m = argv[i + 1] if i + 1 < len(argv) and not argv[i + 1].startswith('-') else None
    if m and os.path.exists(m): m = os.path.basename(m.rstrip('/'))
    groups.append({'app': app, 'mem': used, 'models': [{'name': m, 'size': None}] if m else []})
if not any(g['app'] == 'ComfyUI' for g in groups) and (get('http://127.0.0.1:8188/system_stats') or {}).get('system', {}).get('comfyui_version'):
    g = comfy('8188', '', None)
    if g['models']: groups.append(g)
print(json.dumps(groups[:8], separators=(',', ':')))
PY
# Keep only numeric counters between reports, keyed by PID and start time.
read -r -d '' APPS_PY <<'PY'
import json, os, subprocess, sys, time
then, prev = json.loads(sys.stdin.readline() or '[0,{}]')
ticks = os.sysconf('SC_CLK_TCK') * (os.cpu_count() or 1)
page = os.sysconf('SC_PAGE_SIZE')
gpu = {}
try:
    lines = subprocess.check_output(['nvidia-smi','pmon','-s','u','-c','1'], timeout=2, stderr=subprocess.DEVNULL).splitlines()
    for line in lines:
        fields = line.split()
        if len(fields) >= 4 and fields[1].isdigit() and fields[3].isdigit():
            gpu[int(fields[1])] = int(fields[3])
except (OSError, subprocess.SubprocessError):
    pass
now = time.monotonic()
tasks = {}
try:
    import runpy
    mapper = runpy.run_path(sys.argv[1])
    tasks = mapper['resolve'](mapper['processes']())
except Exception:
    pass
current, apps = {}, {}
for pid in os.listdir('/proc'):
    if not pid.isdigit() or int(pid) == os.getpid(): continue
    try:
        with open('/proc/'+pid+'/stat', 'rb') as f: data = f.read()
        fields = data[data.rindex(b')')+2:].split()
        rss = int(fields[21]) * page
        if rss <= 0: continue
        key = pid + ':' + fields[19].decode()
        current[key] = int(fields[11]) + int(fields[12])
        if key not in prev or now <= then: continue
        try: name = os.path.basename(os.readlink('/proc/'+pid+'/exe'))
        except OSError: name = data[data.index(b'(')+1:data.rindex(b')')].decode(errors='replace')
        if int(pid) in tasks:
            group, tool, title = tasks[int(pid)]
            row = apps.setdefault(group, dict(name=tool,task=title,cpu=0,mem=0,gpu=None))
        else:
            row = apps.setdefault(name, dict(name=name[:64],cpu=0,mem=0,gpu=None))
        row['cpu'] += 100 * (current[key]-prev[key]) / ((now-then)*ticks)
        row['mem'] += rss
        if int(pid) in gpu: row['gpu'] = (row['gpu'] or 0) + gpu[int(pid)]
    except (OSError, ValueError, IndexError): continue
top = []
for metric in ('cpu','gpu','mem','cpu'):
    if not apps or len(top) == 3: break
    name = max(apps, key=lambda n: apps[n][metric] or 0)
    if metric == 'gpu' and not apps[name][metric]: continue
    top.append(apps.pop(name))
print(json.dumps([now,current],separators=(',',':')))
print(json.dumps(top,separators=(',',':')))
others = sorted((a for a in apps.values() if a.get('task')), key=lambda a: -a['cpu'])
print(json.dumps(others[:8],separators=(',',':')))
PY
APP_STATE='[0,{}]'
AI_N=0; PVE_N=0; PVE_DISKS=""
PREV_CPU="$(read_cpu)"; PREV_NET="$(read_net)"; PREV_DISK="$(read_disk)"; PREV_T=$(date +%s.%N)
sleep "$INTERVAL"
while true; do
  # Exit with the desktop app that started us (if any).
  if [ -n "$PARENT_PID" ] && ! kill -0 "$PARENT_PID" 2>/dev/null; then exit 0; fi
  T=$(date +%s.%N); CUR_CPU="$(read_cpu)"; CUR_NET="$(read_net)"; CUR_DISK="$(read_disk)"
  if [ -n "$PY3" ] && [ $((AI_N++ % 5)) -eq 0 ]; then AI="$("$PY3" -I -c "$AI_PY" 2>/dev/null)"; fi
  CPU_JSON="$(paste -d' ' <(echo "$PREV_CPU") <(echo "$CUR_CPU") | awk '
    { d=$6-$3; u=(d>0)?100*(1-($5-$2)/d):0; if(u<0)u=0; v=sprintf("%.1f",u)
      if($1=="cpu") total=v; else cores=cores (cores==""?"":",") v }
    END { printf "\"usage\":%s,\"cores\":[%s]", total, cores }')"
  SEC=$(awk -v a="$PREV_T" -v b="$T" 'BEGIN{ d=b-a; print (d>0 ? d : 1) }')
  read PRX PTX <<< "$PREV_NET"; read RX TX <<< "$CUR_NET"
  read PRD PWR <<< "$PREV_DISK"; read RD WR <<< "$CUR_DISK"
  RATES="$(awk -v s="$SEC" -v a="$PRX" -v b="$RX" -v c="$PTX" -v d="$TX" -v e="$PRD" -v f="$RD" -v g="$PWR" -v h="$WR" \
    'function r(x,y){ v=(y-x)/s; return v<0 ? 0 : v }
     BEGIN{ printf "\"net\":{\"rx\":%.0f,\"tx\":%.0f},\"diskIO\":{\"read\":%.0f,\"write\":%.0f}", r(a,b), r(c,d), r(e,f), r(g,h) }')"
  CUR_RAPL="$(read_rapl)"; CPU_W="$(cpu_power)"; PREV_RAPL="$CUR_RAPL"
  PREV_CPU="$CUR_CPU"; PREV_NET="$CUR_NET"; PREV_DISK="$CUR_DISK"; PREV_T="$T"

  MEM="$(awk '/^MemTotal/ {t=$2} /^MemAvailable/ {a=$2} /^MemFree/ {f=$2} /^Buffers/ {b=$2} /^Cached/ {c=$2} END { if (a=="") a=f+b+c; printf "\"total\":%.0f,\"used\":%.0f", t*1024, (t-a)*1024 }' /proc/meminfo)"
  MHZ="$(awk -F: '/cpu MHz/ { s+=$2; n++ } END { if(n) printf "%.0f", s/n; else print "null" }' /proc/cpuinfo)"
  [ "$MHZ" = "null" ] && [ -f /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq ] && MHZ=$(( $(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq) / 1000 ))
  UPTIME="$(cut -d. -f1 /proc/uptime)"
  DISKS="$(df -P -B1 -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs -x 9p -x drvfs 2>/dev/null | awk 'NR>1 { m=$6; for(i=7;i<=NF;i++) m=m" "$i; if (m ~ /^\/(boot|snap|init$|usr\/lib\/wsl|mnt\/wsl|etc\/pve$)/ || m ~ /\/subvol-[0-9]+-disk-/) next; gsub(/["\\]/,"",m); printf "%s{\"name\":\"%s\",\"total\":%.0f,\"used\":%.0f}", (n++?",":""), m, $2+0, $3+0 }')"

  # BusyBox df (Alpine, HA add-ons) has no -x/-B1: list each real block device once, in KiB.
  [ -z "$DISKS" ] && DISKS="$(df -Pk 2>/dev/null | awk 'NR>1 && $1 ~ /^\/dev\/(sd|nvme|mmcblk|vd|md|dm-)/ && $6 !~ /^\/(boot|snap|etc|run|var|proc|sys)/ && !seen[$1]++ { gsub(/"/,"",$6); printf "%s{\"name\":\"%s\",\"total\":%.0f,\"used\":%.0f}", (n++?",":""), $6, $2*1024, $3*1024 }')"
  if [ -n "$PVE" ] && [ $((PVE_N++ % 15)) -eq 0 ]; then PVE_DISKS="$(pve_storage)"; fi
  [ -n "$PVE_DISKS" ] && DISKS="$DISKS${DISKS:+,}$PVE_DISKS"

  GPUS=""
  if command -v nvidia-smi >/dev/null 2>&1; then
    while IFS=, read -r name util temp mu mt pw pl fan clk; do
      name="$(trim "$name")"; util="$(trim "$util")"; temp="$(trim "$temp")"; mu="$(trim "$mu")"; mt="$(trim "$mt")"
      pw="$(trim "$pw")"; pl="$(trim "$pl")"; fan="$(trim "$fan")"; clk="$(trim "$clk")"
      GPUS="$GPUS${GPUS:+,}{\"name\":\"$(esc "$name")\",\"vendor\":\"nvidia\",\"usage\":$(num "$util"),\"temp\":$(num "$temp"),\"memUsed\":$(awk -v v="$mu" 'BEGIN{ if(v ~ /^[0-9]+(\.[0-9]+)?$/) printf "%.0f", v*1048576; else print "null" }'),\"memTotal\":$(awk -v v="$mt" 'BEGIN{ if(v ~ /^[0-9]+(\.[0-9]+)?$/) printf "%.0f", v*1048576; else print "null" }'),\"power\":$(num "$pw"),\"powerLimit\":$(num "$pl"),\"fan\":$(num "$fan"),\"clockMHz\":$(num "$clk")}"
    done < <(nvidia-smi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total,power.draw,power.limit,fan.speed,clocks.gr --format=csv,noheader,nounits 2>/dev/null)
  fi
  for card in /sys/class/drm/card[0-9]; do  # AMD GPUs
    [ -f "$card/device/gpu_busy_percent" ] || continue
    U=$(num "$(cat "$card/device/gpu_busy_percent" 2>/dev/null)")
    MU=$(num "$(cat "$card/device/mem_info_vram_used" 2>/dev/null)")
    MT=$(num "$(cat "$card/device/mem_info_vram_total" 2>/dev/null)")
    GT=null; for h in "$card"/device/hwmon/hwmon*/temp1_input; do [ -r "$h" ] && GT=$(num "$(awk '{ printf "%.1f", $1/1000 }' "$h" 2>/dev/null)"); done
    GP=null; for h in "$card"/device/hwmon/hwmon*/power1_average; do [ -r "$h" ] && GP=$(num "$(awk '{ printf "%.1f", $1/1e6 }' "$h" 2>/dev/null)"); done
    GPUS="$GPUS${GPUS:+,}{\"name\":\"AMD GPU\",\"vendor\":\"amd\",\"usage\":$U,\"temp\":$GT,\"memUsed\":$MU,\"memTotal\":$MT,\"power\":$GP}"
  done

  APPS=""; OTHER=""
  if [ -n "$PY3" ]; then
    RESULT="$("$PY3" -I -c "$APPS_PY" "$DIR/taskmap.py" <<< "$APP_STATE" 2>/dev/null)"
    if [[ "$RESULT" == *$'\n'* ]]; then
      APP_STATE="${RESULT%%$'\n'*}"
      REST="${RESULT#*$'\n'}"
      APPS="${REST%%$'\n'*}"
      OTHER="${REST#*$'\n'}"
    fi
  fi
  BODY="{\"id\":\"$(esc "${DEVICE_ID:-$ID}")\",\"hostname\":\"$(esc "$HOST")\",\"platform\":\"linux\",\"appVersion\":\"$(esc "${DM_APP_VERSION:-}")\",\"os\":\"$(esc "$OS")\",\"formFactor\":\"$FORM\",\"power\":{\"cpu\":$(num "$CPU_W")},\"uptime\":$UPTIME,\"cpu\":{\"name\":\"$(esc "$CPU_NAME")\",\"threads\":$THREADS,\"clockMHz\":$MHZ,\"temp\":$(cpu_temp),$CPU_JSON},\"memory\":{$MEM},\"gpus\":[$GPUS],\"disks\":[$DISKS],$RATES,\"otherTasks\":${OTHER:-null},\"apps\":${APPS:-null},\"ai\":${AI:-null}}"
  if [ "$DM_REPORT_PIPE" = 1 ]; then
    printf '%s\n' "$BODY"
  else
    printf '%s' "$BODY" | curl -q --proto '=https' -fsS -m 5 -H @/dev/fd/3 -H 'Content-Type: application/json' --data-binary @- "$HUB/api/report" 3<<<"Authorization: Bearer $TOKEN" >/dev/null 2>&1
  fi
  sleep "$INTERVAL"
done
