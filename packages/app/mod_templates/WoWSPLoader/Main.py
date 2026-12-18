# -*- coding: utf-8 -*-
"""WoWSP overlay loader — PnFMods mod (API_v1.0).

Runs inside the World of Warships client through the PnFMods channel.

It CANNOT launch WoWSP. The PnFMods sandbox exposes no process-launch
API; imports are allowlisted and builtins are whitelisted (no globals(),
no eval, and on Lesta even the exception classes are absent). subprocess
and threading are not guaranteed to exist and are deliberately not used.

What it does instead is publish a file-bridge heartbeat from the game
process so a desktop consumer can later prove the loader is loaded, in
which phase the client is, and whether the user wants overlay mode on (read
from the existing [tools."overlay.loader"] table of ../../wowsp.toml —
the shared res_mods/wowsp.toml contract). See docs/en/designs/mod-hub.md
and scripts/check_overlay_loader.py, the offline sandbox harness that runs
this file under the same crippled builtins set as the in-game probe's.

Style: Python 2.7 syntax, bare excepts only, hand-rolled JSON, no
globals()/eval, only the live-proven `time` import. The per-tick writes
rewrite whole files; the sandbox has no append mode.
"""
import time

API_VERSION = 'API_v1.0'

LOADER_VERSION = '0.1.0'
PREFIX = 'WOWSP_LOADER '
HEARTBEAT_FILE = 'heartbeat.json'
STATUS_FILE = 'status.json'
CONFIG_FILE = '../../wowsp.toml'
CONFIG_TOOL = '[tools."overlay.loader"]'

# Defaults mirror the installer seed; the loader never rewrites the file.
CONFIG_DEFAULTS = {'enabled': 1, 'heartbeat_seconds': 2}

_DIGITS = '0123456789'
_state = {'phase': 'load', 'last_status': ''}


def _fmt(value):
    """`str(value)` without resolving the (sandbox-withheld) builtin."""
    try:
        return '%s' % (value,)
    except:
        return '?'


def _parse_int(raw):
    """Digit string -> int, hand-rolled (sign honoured, junk -> 0)."""
    raw = _fmt(raw).strip()
    negative = raw[:1] == '-'
    if negative or raw[:1] == '+':
        raw = raw[1:]
    number = 0
    for ch in raw:
        try:
            digit = _DIGITS.index(ch)
        except:
            return 0
        number = number * 10 + digit
    if negative:
        return -number
    return number


def _to_int(value):
    """Integer view of a number without the int/float builtins."""
    try:
        return _parse_int('%d' % (value,))
    except:
        pass
    try:
        return _parse_int(('%s' % (value,)).strip())
    except:
        return 0


def _is_number(value):
    """Whether value formats as an integer (the only JSON numbers we write)."""
    try:
        '%d' % (value,)
        return True
    except:
        return False


def _json_escape(text):
    """Quote + escape one string for the flat JSON bridge bodies."""
    out = []
    idx = 0
    while idx < len(text):
        ch = text[idx]
        if ch == '\\':
            out.append('\\\\')
        elif ch == '"':
            out.append('\\"')
        elif ch == '\n':
            out.append('\\n')
        elif ch == '\r':
            out.append('\\r')
        elif ch == '\t':
            out.append('\\t')
        else:
            out.append(ch)
        idx += 1
    return '"' + ''.join(out) + '"'


def _json_value(value):
    """JSON literal for the flat scalar values these bodies carry."""
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if value is None:
        return 'null'
    if _is_number(value):
        return '%d' % (value,)
    return _json_escape(_fmt(value))


def _json_object(pairs):
    """Flat, insertion-ordered JSON object."""
    parts = []
    for key, value in pairs:
        parts.append(_json_escape(_fmt(key)) + ':' + _json_value(value))
    return '{' + ','.join(parts) + '}'


def _read_text(name):
    """Read one relative file; None on any sandbox/filesystem failure."""
    stream = None
    try:
        stream = open(name, 'r')
        return stream.read()
    except:
        return None
    finally:
        try:
            if stream is not None:
                stream.close()
        except:
            pass


def _write(name, text):
    """Rewrite one bridge file whole; binary first, text fallback."""
    data = text + '\n'
    try:
        stream = open(name, 'wb')
        try:
            stream.write(data.encode('utf-8'))
        except:
            stream.write(data)
        stream.close()
        return True
    except:
        try:
            stream.close()
        except:
            pass
    try:
        stream = open(name, 'w')
        stream.write(data)
        stream.close()
        return True
    except:
        try:
            stream.close()
        except:
            pass
        return False


def _load_config():
    """Read [tools."overlay.loader"] off ../../wowsp.toml (tiny parser).

    Only our own integer keys are honoured; everything else, including a
    missing/unreadable manifest, falls back to CONFIG_DEFAULTS.
    """
    config = CONFIG_DEFAULTS.copy()
    body = _read_text(CONFIG_FILE)
    if body is None:
        return config
    inside = False
    for line in body.splitlines():
        text = line.strip()
        if text.startswith('['):
            inside = text == CONFIG_TOOL
            continue
        if not inside or '=' not in text or text.startswith('#'):
            continue
        key, _, raw = text.partition('=')
        key = key.strip()
        raw = raw.split('#', 1)[0].strip()
        if key in CONFIG_DEFAULTS and raw.lstrip('-+').isdigit():
            config[key] = _parse_int(raw)
    return config


def _now_ms():
    return _to_int(time.time() * 1000)


def _overlay_requested(config):
    return 1 if config.get('enabled', 1) == 1 else 0


def _interval(config):
    """Port-phase callback interval: the configured seconds, bounded 1..30."""
    seconds = _to_int(config.get('heartbeat_seconds', 2))
    if seconds < 1:
        return 1
    if seconds > 30:
        return 30
    return seconds


def _heartbeat_body(phase, config, now_ms):
    """heartbeat.json — flat scalars only; t is epoch milliseconds."""
    return _json_object([
        ('v', LOADER_VERSION),
        ('t', now_ms),
        ('phase', phase),
        ('overlay', _overlay_requested(config)),
        ('launch', 'unsupported'),
    ])


def _status_body(config):
    """status.json — the durable "what can this loader do" statement."""
    return _json_object([
        ('v', LOADER_VERSION),
        ('api', API_VERSION),
        ('launch', 'unsupported'),
        ('reason', 'PnFMods sandbox has no process-launch API'),
        ('overlay', _overlay_requested(config)),
        ('heartbeat_seconds', _interval(config)),
    ])


def _write_status(config):
    body = _status_body(config)
    if body == _state.get('last_status'):
        return
    # Cache only AFTER a successful write: a transient first-tick failure
    # must be retried by the next tick instead of suppressing status.json for
    # the rest of the session.
    if _write(STATUS_FILE, body):
        _state['last_status'] = body


def _tick():
    """Refresh the bridge files; all failures stay inside the callback."""
    config = _load_config()
    _write_status(config)
    _write(HEARTBEAT_FILE, _heartbeat_body(_state.get('phase', 'load'), config, _now_ms()))


def _on_battle_start(*args):
    _state['phase'] = 'battle'
    _tick()


def _on_battle_quit(*args):
    _state['phase'] = 'port'
    _tick()


def _on_event(name, data=None):
    """Coarse phase tracking off the SFM event bus (diagnostic only)."""
    text = _fmt(name)
    if text == 'window.hide':
        try:
            if data.get('windowName') == 'Battle':
                _state['phase'] = 'port'
                _tick()
        except:
            pass


def _schedule():
    """Re-arm the heartbeat callback (1 s in battle, config port cadence)."""
    handle = [0]

    def tick():
        try:
            try:
                callbacks.cancel(handle[0])
            except:
                pass
            _tick()
        except:
            pass
        try:
            _schedule()
        except:
            pass

    interval = 1 if _state.get('phase') == 'battle' else _interval(_load_config())
    handle[0] = callbacks.callback(interval, tick)


def _log(message):
    try:
        utils.logInfo(PREFIX + message)
    except:
        pass


def _boot():
    _state['phase'] = 'port'
    _tick()
    try:
        events.onBattleStart(_on_battle_start)
    except:
        pass
    try:
        events.onBattleQuit(_on_battle_quit)
    except:
        pass
    try:
        events.onSFMEvent(_on_event)
    except:
        pass
    try:
        _schedule()
    except:
        pass
    _log('loader ' + LOADER_VERSION + ' loaded launch=unsupported')


try:
    _boot()
except:
    try:
        _log('loader boot failed')
    except:
        pass
