"""Local PID -> task labels. Never emit paths, argv, session IDs or environments."""
import ctypes
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys

UUID = re.compile(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}')
HOME = Path.home()


def codex_id(pid):
    """Read only the inherited thread marker of a direct Codex child."""
    if sys.platform == 'darwin':
        # KERN_PROCARGS2 has an executable, N argv strings, then environment.
        # Skip argv explicitly so a command containing a marker cannot match.
        buf = ctypes.create_string_buffer(1024 * 1024)
        size = ctypes.c_size_t(len(buf))
        mib = (ctypes.c_int * 3)(1, 49, pid)
        if ctypes.CDLL(None).sysctl(mib, 3, buf, ctypes.byref(size), None, 0):
            return
        data = buf.raw[:size.value]
        argc = int.from_bytes(data[:4], 'little')
        pos = data.index(b'\0', 4)
        while pos < len(data) and data[pos] == 0:
            pos += 1
        for _ in range(argc):
            pos = data.index(b'\0', pos) + 1
        data = data[pos:]
    else:
        with open('/proc/%d/environ' % pid, 'rb') as stream:
            data = stream.read(1024 * 1024)
    match = re.search(rb'(?:^|\x00)CODEX_THREAD_ID=([0-9a-fA-F-]{36})\x00', data)
    if match and UUID.fullmatch(match[1].decode()):
        return match[1].decode()


def query(path, sql, keys):
    if not keys or not path.is_file():
        return []
    try:
        db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.05)
        try:
            db.execute('PRAGMA trusted_schema=OFF')
            return db.execute(sql.replace('KEYS', ','.join('?' for _ in keys)), tuple(keys)).fetchall()
        finally:
            db.close()
    except sqlite3.Error:
        return []


def labels(sessions):
    # Never fall back to Codex "title": it can be the entire first prompt.
    ids = {sid for (provider, sid) in sessions if provider == 'codex'}
    names = query(HOME/'.codex/state_5.sqlite',
                  'SELECT id, substr(name,1,80) FROM threads WHERE id IN (KEYS)', ids)
    for sid, name in names:
        sessions['codex', sid] = name
    matches = query(HOME/'.t3/userdata/statev2.sqlite', """
        SELECT DISTINCT p.provider, json_extract(p.payload_json,'$.nativeThreadRef.nativeId'),
               t.thread_id, substr(t.title,1,80)
        FROM orchestration_v2_projection_provider_threads p
        JOIN orchestration_v2_projection_threads t ON t.thread_id=p.thread_id
        WHERE p.provider IN ('codex','claudeAgent') AND t.deleted_at IS NULL
          AND json_extract(p.payload_json,'$.nativeThreadRef.strength')='strong'
          AND json_extract(p.payload_json,'$.nativeThreadRef.nativeId') IN (KEYS)
        """, {sid for _, sid in sessions})
    t3 = {}
    for provider, sid, thread, title in matches:
        key = (provider, sid)
        t3[key] = None if key in t3 else title
    result = {}
    for key, name in sessions.items():
        provider, sid = key
        app = 'Codex' if provider == 'codex' else 'Claude Code'
        if t3.get(key):
            app, name = 'T3', t3[key]
        label = ' '.join(name.split())[:64] if isinstance(name, str) else ''
        result[key] = [app, label or 'Task ' + sid[-8:]]
    return result


def processes():
    # Claude's procStart uses UTC. Verify both the PID and creation time.
    text = subprocess.check_output(['ps','-ww','-U',str(os.getuid()),'-o','pid=,ppid=,lstart=,comm='],
                                   env=dict(os.environ, TZ='UTC', LC_ALL='C'), timeout=2)
    rows = {}
    for line in text.decode(errors='replace').splitlines():
        fields = line.split(None, 7)
        if len(fields) == 8 and fields[0].isdigit() and fields[1].isdigit():
            rows[int(fields[0])] = (int(fields[1]), ' '.join(fields[2:7]), os.path.basename(fields[7]).lower())
    return rows


def resolve(rows):
    roots, sessions = {}, {}
    for pid, (parent, start, exe) in rows.items():
        try:
            if exe in ('claude', 'node'):
                path = HOME / ('.claude/sessions/%d.json' % pid)
                if path.is_file() and not path.is_symlink() and path.stat().st_size < 65536:
                    with path.open() as f:
                        record = json.load(f)
                    if (record.get('pid') == pid and ' '.join(record.get('procStart','').split()) == start
                            and UUID.fullmatch(record.get('sessionId',''))):
                        roots[pid] = key = ('claudeAgent', record['sessionId'])
                        sessions[key] = record.get('name')
                        continue
            if parent in rows and rows[parent][2] == 'codex':
                sid = codex_id(pid)
                if sid:
                    roots[pid] = key = ('codex', sid)
                    sessions[key] = None
        except (OSError, ValueError, AttributeError, TypeError):
            continue
    names = labels(sessions)
    groups = {key: i for i, key in enumerate(sessions)}
    result = {}
    for pid in rows:
        current = pid
        for _ in range(64):
            if current in roots:
                key = roots[current]
                result[pid] = [groups[key], *names[key]]
                break
            if current not in rows:
                break
            current = rows[current][0]
    return result


if __name__ == '__main__':
    print(json.dumps(resolve(processes()), separators=(',', ':')))
