#!/usr/bin/env python3
"""Raven meeting triage sync (v2).

Every run (launchd, every 10 minutes):
  1. Refreshes the calendar cache Raven reads for template choice
     (<userData>/calendar-cache.json, via ~/.local/bin/raven-eventkit).
  2. Writes to GBrain (Mac mini, `gbrain serve` over ssh, MCP stdio):
       meetings/raven/<date>/<session-id>   one page per meeting
       action-items/raven/<item-id>          one page per action item
       meetings/raven/<date>                 day index
       meetings/raven/inbox                  uncertain items for triage
       archive/raven/transcripts/<id>        transcripts (embed_skip; git-ignored)
     Pages are rewritten only when their content hash changes.
  3. Sends Anton's confident items (is_anton=yes, confidence >= 0.8, meeting
     within 7 days, not done) to the to-do sink (Apple Reminders, list
     «Встречи»), each at most once (state file + raven:<id> tag in notes).

Never prints meeting content; logs counts and slugs only.
"""
import argparse
import asyncio
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
from zoneinfo import ZoneInfo

USER_DATA = Path.home() / 'Library/Application Support/project-raven'
DB = USER_DATA / 'data/raven.db'
CALENDAR_CACHE = USER_DATA / 'calendar-cache.json'
STATE = Path.home() / 'Library/Application Support/raven-triage/state.json'
EVENTKIT = Path.home() / '.local/bin/raven-eventkit'
TZ = ZoneInfo('Europe/Moscow')
OWNER = 'Антон Шуляк'
OWNER_RE = re.compile(r'антон|шуляк|anton|shulyak', re.I)
REMINDER_LIST = 'Встречи'
CONFIDENCE_MIN = 0.8
REMINDER_MAX_AGE = timedelta(days=7)
INBOX_MAX_AGE = timedelta(days=21)
TRANSCRIPT_PREFIX = 'archive/raven/transcripts/'
HEADINGS = re.compile(r'^ {0,3}(#{1,6})[ \t]+(.+)$', re.MULTILINE)
ACTION_SECTIONS = re.compile(r'^(action items|задачи|задачи и ответственные|договор[её]нности и задачи|задачи и следующий контакт|вопросы и задачи|действия|поручения)$', re.I)
NOT_A_MEETING = re.compile(r'просмотреть фронтовые пул{1,2} ?реквесты|проставить дежурного|^\s*платформ', re.I)
DUE_HINT = re.compile(r'срок|\d|недел|понедельник|вторник|сред[уа]|четверг|пятниц|суббот|воскрес|завтра|сегодня|месяц|следующ|конц|\bдо\b', re.I)
RAVEN_BLOCK = re.compile(r'```\s*raven-actions\s*\n[\s\S]*?(```|$)', re.I)


def log(msg):
    print(f'{datetime.now(TZ):%Y-%m-%d %H:%M:%S} {msg}', flush=True)


# ---------------------------------------------------------------- calendar

def refresh_calendar_cache():
    """Dump events for [-14d, +2d] for Raven. Returns the event list (or the old cache)."""
    now = datetime.now(timezone.utc)
    fmt = '%Y-%m-%dT%H:%M:%SZ'
    try:
        out = subprocess.run([str(EVENTKIT), 'events', (now - timedelta(days=14)).strftime(fmt), (now + timedelta(days=2)).strftime(fmt)],
                             capture_output=True, text=True, timeout=60)
        if out.returncode != 0:
            raise RuntimeError(out.stderr.strip() or f'exit {out.returncode}')
        events = json.loads(out.stdout)
        payload = json.dumps({'generated_at': now.strftime(fmt), 'events': events}, ensure_ascii=False)
        fd, tmp = tempfile.mkstemp(dir=USER_DATA, prefix='.calendar-cache.')
        with os.fdopen(fd, 'w') as fh:
            fh.write(payload)
        os.chmod(tmp, 0o600)
        os.replace(tmp, CALENDAR_CACHE)
        return events
    except Exception as err:  # noqa: BLE001 - keep syncing without calendar
        log(f'calendar: not refreshed ({err}); using the previous cache if any')
        try:
            return json.loads(CALENDAR_CACHE.read_text()).get('events', [])
        except Exception:  # noqa: BLE001
            return []


def overlapping_event(events, started_ms, ended_ms):
    start = started_ms / 1000
    end = (ended_ms / 1000) if ended_ms and ended_ms > started_ms else start + 1800
    best, best_overlap = None, 0
    for e in events:
        if e.get('allDay') or not e.get('title') or NOT_A_MEETING.search(e['title']):
            continue
        try:
            s = datetime.fromisoformat(e['start'].replace('Z', '+00:00')).timestamp()
            f = datetime.fromisoformat(e['end'].replace('Z', '+00:00')).timestamp()
        except (KeyError, ValueError):
            continue
        overlap = min(end, f) - max(start, s)
        if overlap > best_overlap:
            best, best_overlap = e, overlap
    return best if best and best_overlap >= min(300, (end - start) / 3) else None


def person(p):
    if not p:
        return ''
    name, email = (p.get('name') or '').strip(), (p.get('email') or '').strip()
    return f'{name} <{email}>' if name and email else name or email


def attendees_of(event):
    seen, people = set(), []
    for p in (event.get('attendees') or []) + ([event['organizer']] if event.get('organizer') else []):
        key = (p.get('email') or p.get('name') or '').lower()
        if key and key not in seen:
            seen.add(key)
            people.append(p)
    # EventKit returns attendees in no stable order; sort so page hashes are stable.
    return sorted(people, key=lambda p: ((p.get('name') or '').lower(), (p.get('email') or '').lower()))


# ---------------------------------------------------------------- action items

def norm(text):
    return re.sub(r'\s+', ' ', re.sub(r'[^\w\s]', ' ', text.lower())).strip()


def item_id(session_id, task):
    return f'{session_id[:8]}-{hashlib.sha1(norm(task).encode()).hexdigest()[:8]}'


def parse_deadline(raw, meeting_day):
    if not raw:
        return None
    raw = raw.strip()
    m = re.search(r'\b(\d{4})-(\d{2})-(\d{2})\b', raw)
    if m:
        return m.group(0)
    m = re.search(r'\b(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?\b', raw)
    if m:
        year = int(m.group(3)) if m.group(3) else meeting_day.year
        year += 2000 if year < 100 else 0
        try:
            d = datetime(year, int(m.group(2)), int(m.group(1))).date()
            if not m.group(3) and d < meeting_day - timedelta(days=30):
                d = d.replace(year=d.year + 1)
            return d.isoformat()
        except ValueError:
            return None
    if re.search(r'\bсегодня\b', raw, re.I):
        return meeting_day.isoformat()
    if re.search(r'\bзавтра\b', raw, re.I):
        return (meeting_day + timedelta(days=1)).isoformat()
    return None


def guess_is_anton(owner):
    o = (owner or '').strip().lower()
    if not o or re.match(r'не (назначен|указан)', o):
        return 'unknown', 0.0
    if OWNER_RE.search(o):
        rest = re.sub(r'антон\w*|шуляк\w*|anton|shulyak|константинович', '', o)
        # "Антон Шуляк" alone is explicit; "агент (через Антона)", "Антон и Саша", "(предложение…)" are not.
        return ('yes', 0.85) if not re.search(r'\w', rest) else ('likely', 0.65)
    if re.search(r'\bя\b|мной|владелец заметок', o):
        return 'likely', 0.6
    if re.search(r'докладчик|ведущ|выступающ|спикер|speaker|участник|команда|все\b', o):
        return 'unknown', 0.3
    return 'no', 0.7


def regex_items(summary, meeting_day):
    """Fallback for summaries without a raven-actions block (older sessions)."""
    headings = list(HEADINGS.finditer(summary))
    for index, heading in enumerate(headings):
        if not ACTION_SECTIONS.match(heading[2].strip(' *:#')):
            continue
        end = next((h.start() for h in headings[index + 1:] if len(h[1]) <= len(heading[1])), len(summary))
        for raw in re.findall(r'^(?:[-*+]|\d+[.)])[ \t]+(.+(?:\n[ \t]+[^\n]+)*)', summary[heading.end():end], re.MULTILINE):
            text = ' '.join(raw.replace('**', '').split())
            if re.match(r'^(нет\b|не (было|зафиксировано|названо)\b|none\b|no action items\b)', text, re.I):
                continue
            owner = re.search(r'ответственн\w*\s*[—:–-]\s*([^;]+)', text, re.I)
            due = re.search(r'срок\w*\s*[—:–-]\s*([^;]+)', text, re.I)
            parts = [p.strip() for p in text.split(';')]
            segs = [x.strip() for x in re.split(r'\s+[—–]\s+', parts[0])]
            task, owner_text, due_text = parts[0], '', ''
            if owner:
                owner_text = owner.group(1).strip()
            elif len(segs) >= 2 and len(segs[0].split()) <= 4:
                # "Owner — task; more; срок — …" style
                owner_text = segs[0]
                has_due = len(parts) == 1 and len(segs) >= 3 and DUE_HINT.search(segs[-1])
                task = '; '.join([' — '.join(segs[1:-1] if has_due else segs[1:])] +
                                 [p for p in parts[1:] if not re.match(r'срок', p, re.I)])
                due_text = segs[-1] if has_due else ''
            elif len(parts) >= 3:
                owner_text, due_text = parts[1], parts[2]
            if due:
                due_text = due.group(1).strip()
            due_text = re.sub(r'^срок\w*\s*[—:–-]?\s*', '', due_text, flags=re.I).strip(' .')
            if re.search(r'не указан|не назван|нет$', due_text, re.I):
                due_text = ''
            is_anton, confidence = guess_is_anton(owner_text)
            if is_anton in ('unknown', 'no') and OWNER_RE.search(task):
                is_anton, confidence = 'likely', 0.5
            yield {'task': task, 'assignee': owner_text or 'не назначен', 'deadline': parse_deadline(due_text, meeting_day),
                   'deadline_raw': due_text or None, 'is_anton': is_anton, 'is_anton_confidence': confidence,
                   'context': None, 'evidence': None, 'source': 'regex'}


def session_items(row, meeting_day):
    try:
        stored = json.loads(row['action_items_json'] or 'null')
    except json.JSONDecodeError:
        stored = None
    if isinstance(stored, list) and stored and any('is_anton' in (i or {}) for i in stored):
        items = []
        for i in stored:
            if not isinstance(i, dict) or not i.get('task'):
                continue
            items.append({**i, 'deadline': parse_deadline(i.get('deadline'), meeting_day) or None, 'source': 'raven-actions'})
        return items
    return list(regex_items(row['summary'] or '', meeting_day))


# ---------------------------------------------------------------- pages

def frontmatter(fields):
    lines = ['---']
    for key, value in fields.items():
        if value is None or value == [] or value == '':
            continue
        lines.append(f'{key}: {json.dumps(value, ensure_ascii=False)}')
    return lines


def page(fields, body):
    body = body.rstrip() + '\n'
    digest = hashlib.sha256((json.dumps(fields, ensure_ascii=False, sort_keys=True) + body).encode()).hexdigest()
    return '\n'.join(frontmatter({**fields, 'raven_digest_hash': digest}) + ['---', '', body]), digest


def transcript_lines(raw):
    for entry in json.loads(raw or '[]'):
        speech = (entry.get('text') or '').strip()
        if not speech or entry.get('isFinal') is False:
            continue
        at = datetime.fromtimestamp(entry['timestamp'] / 1000, TZ)
        name = OWNER if entry.get('source') == 'mic' else entry.get('speakerName') or entry.get('speakerId') or 'Собеседник'
        quote = '\n> '.join(speech.splitlines())
        yield f"> {at:%H:%M:%S} {' '.join(name.split())}: {quote}"


def build(rows, modes, events, state, now):
    pages, routed = {}, []
    days = defaultdict(list)
    inbox = []
    for row in rows:
        sid = row['id']
        started = datetime.fromtimestamp(row['started_at'] / 1000, TZ)
        ended = datetime.fromtimestamp(row['ended_at'] / 1000, TZ)
        day = started.date()
        title = ' '.join((row['title'] or 'Встреча').split())
        try:
            ctx = json.loads(row['meeting_context_json'] or 'null') or {}
        except json.JSONDecodeError:
            ctx = {}
        event = ctx.get('calendar') or overlapping_event(events, row['started_at'], row['ended_at'])
        people = attendees_of(event) if event else []
        template = ctx.get('notesModeName') or modes.get(row['mode_id']) or None
        meeting_slug = f'meetings/raven/{day.isoformat()}/{sid}'
        transcript_slug = None
        lines = list(transcript_lines(row['transcript_json']))
        if lines:
            transcript_slug = f'{TRANSCRIPT_PREFIX}{sid}'
            pages[transcript_slug] = page(
                {'title': f'Транскрипт Raven {day} {started:%H:%M} - {title}', 'type': 'transcript', 'date': day.isoformat(),
                 'tags': ['raven-transcript'], 'embed_skip': {'reason': 'private_transcript'}},
                '\n\n'.join([f'Встреча: [[{meeting_slug}]]', 'Время реплик указано по Москве.', *lines]))
        summary = RAVEN_BLOCK.sub('', (row['summary'] or '')).strip()
        items = session_items(row, day) if summary else []
        age = now - ended
        item_lines = []
        for n, item in enumerate(items, 1):
            iid = item_id(sid, item['task'])
            seen = state['items'].setdefault(iid, {'first_seen': now.isoformat(timespec='minutes'), 'session_id': sid})
            is_anton = item.get('is_anton') or 'unknown'
            confidence = float(item.get('is_anton_confidence') or 0)
            done = bool(item.get('done'))
            if seen.get('reminder_id'):
                route = 'reminders'
            elif done or is_anton == 'no':
                route = 'none'
            elif is_anton == 'yes' and confidence >= CONFIDENCE_MIN and age <= REMINDER_MAX_AGE:
                route = 'reminders'
            elif is_anton in ('yes', 'likely') and age <= INBOX_MAX_AGE:
                route = 'inbox'
            elif is_anton == 'unknown' and age <= REMINDER_MAX_AGE:
                route = 'inbox'
            else:
                route = 'none'
            slug = f'action-items/raven/{iid}'
            meta = {'title': item['task'][:120], 'type': 'action-item', 'date': day.isoformat(), 'tags': ['raven-action'],
                    'status': 'done' if done else 'open', 'owner': item.get('assignee'), 'is_anton': is_anton,
                    'is_anton_confidence': round(confidence, 2), 'deadline': item.get('deadline'), 'deadline_raw': item.get('deadline_raw'),
                    'meeting': meeting_slug, 'session_id': sid, 'route': route, 'extracted_by': item.get('source')}
            body = [f"# {item['task']}", '',
                    f'- Встреча: [[{meeting_slug}]] «{title}», {started:%d.%m.%Y %H:%M} МСК',
                    f"- Ответственный: {item.get('assignee') or 'не назначен'}",
                    f"- Это задача Антона: {is_anton} ({confidence:.2f})",
                    f"- Срок: {item.get('deadline') or item.get('deadline_raw') or 'не указан'}"]
            if item.get('context'):
                body.append(f"- Контекст: {item['context']}")
            if item.get('evidence'):
                body.append(f"- Цитата: {item['evidence']}")
            body.append(f'- Маршрут: {route}')
            pages[slug] = page(meta, '\n'.join(body))
            owner = item.get('assignee') or 'не назначен'
            due = item.get('deadline') or item.get('deadline_raw') or 'срок не указан'
            item_lines.append(f"- [[{slug}]] {item['task']} — {owner} — {due} (is_anton: {is_anton} {confidence:.2f}, {route})")
            entry = {'id': iid, 'slug': slug, 'task': item['task'], 'owner': owner, 'due': item.get('deadline'), 'due_raw': item.get('deadline_raw'),
                     'is_anton': is_anton, 'confidence': confidence, 'meeting_slug': meeting_slug, 'title': title, 'started': started,
                     'first_seen': seen['first_seen'], 'session_id': sid, 'context': item.get('context')}
            if route == 'reminders' and not seen.get('reminder_id'):
                routed.append(entry)
            elif route == 'inbox':
                reason = 'старше 7 дней' if is_anton == 'yes' and confidence >= CONFIDENCE_MIN else 'не уверен, чья задача'
                inbox.append({**entry, 'reason': reason})
        meta = {'title': title, 'type': 'meeting', 'date': day.isoformat(), 'tags': ['raven-meeting'], 'session_id': sid,
                'started': started.isoformat(timespec='minutes'), 'ended': ended.isoformat(timespec='minutes'),
                'calendar_title': (event or {}).get('title'), 'organizer': person((event or {}).get('organizer')),
                'attendees': [person(p) for p in people], 'template': template,
                'template_source': ctx.get('templateSource'), 'summary_model': row['summary_model'],
                'action_items': len(items)}
        body = [f'# {title}', '',
                f'- Когда: {started:%d.%m.%Y %H:%M}–{ended:%H:%M} МСК',
                f"- Событие в календаре: {(event or {}).get('title') or 'не найдено'}"]
        if event and event.get('organizer'):
            body.append(f"- Организатор: {person(event['organizer'])}")
        if people:
            body.append(f"- Участники ({len(people)}): " + '; '.join(person(p) for p in people))
        body.append(f"- Шаблон: {template or 'нет'}" + (f" ({ctx.get('templateSource')}: {ctx.get('templateReason')})" if ctx.get('templateSource') else ''))
        if transcript_slug:
            body.append(f'- Транскрипт: [[{transcript_slug}]]')
        body.append(f'- День: [[meetings/raven/{day.isoformat()}]]')
        body += ['', '## Задачи', '\n'.join(item_lines) or ('Задач нет.' if summary else 'Саммари ещё нет.')]
        if summary:
            nested = HEADINGS.sub(lambda m: '#' * min(6, len(m[1]) + 2) + ' ' + m[2], summary)
            body += ['', '## Саммари', nested]
        pages[meeting_slug] = page(meta, '\n'.join(body))
        days[day].append((started, title, meeting_slug, bool(summary), len(items)))
    for day, meetings in days.items():
        lines = [f"- {s:%H:%M} [[{slug}]] {t}" + ('' if has else ' (без саммари)') + (f', задач: {n}' if n else '')
                 for s, t, slug, has, n in sorted(meetings)]
        pages[f'meetings/raven/{day.isoformat()}'] = page(
            {'title': f'Встречи Raven {day.isoformat()}', 'type': 'meeting', 'date': day.isoformat(), 'tags': ['raven-meeting', 'raven-day']},
            f'Встреч: {len(meetings)}.\n\n' + '\n'.join(lines) + '\n\nЗадачи со встреч и неясные пункты: [[meetings/raven/inbox]]')
    inbox.sort(key=lambda e: e['started'], reverse=True)
    body = ['Задачи со встреч, которые не ушли в Reminders автоматически: неясно, чьи они, или встреча старше 7 дней.',
            'Для разбора: подтвердить «моя / не моя», при необходимости добавить в Reminders вручную.', '']
    by_day = defaultdict(list)
    for e in inbox:
        by_day[e['started'].date()].append(e)
    for day in sorted(by_day, reverse=True):
        body.append(f'## {day:%d.%m.%Y}')
        for e in by_day[day]:
            due = e['due'] or e['due_raw'] or 'срок не указан'
            body.append(f"- [[{e['slug']}]] {e['task']} — {e['owner']} — {due}; встреча «{e['title']}» {e['started']:%H:%M}; "
                        f"is_anton: {e['is_anton']} {e['confidence']:.2f}; причина: {e['reason']}; в списке с {e['first_seen'][:10]}")
        body.append('')
    if not inbox:
        body.append('Пусто.')
    pages['meetings/raven/inbox'] = page({'title': 'Raven: входящие задачи со встреч', 'type': 'meeting-inbox', 'tags': ['raven-inbox'],
                                          'items': len(inbox)}, '\n'.join(body))
    return pages, routed, len(inbox)


# ---------------------------------------------------------------- to-do sinks

class AppleRemindersSink:
    name = 'apple-reminders'

    def __init__(self, list_name=REMINDER_LIST):
        self.list_name = list_name
        self._existing = None

    def _run(self, args, stdin=None):
        out = subprocess.run([str(EVENTKIT), *args], input=stdin, capture_output=True, text=True, timeout=120)
        if out.returncode != 0:
            raise RuntimeError(out.stderr.strip() or f'exit {out.returncode}')
        return json.loads(out.stdout)

    def existing(self):
        if self._existing is None:
            self._existing = self._run(['reminders-find', self.list_name, 'raven:'])
        return self._existing

    def find(self, entry):
        tag = f"raven:{entry['id']}"
        for r in self.existing():
            if tag in (r.get('notes') or ''):
                return r['id']
        # Same meeting, near-identical wording (a regenerated summary): treat as a duplicate.
        for r in self.existing():
            if f"session:{entry['session_id']}" in (r.get('notes') or '') and \
                    difflib.SequenceMatcher(None, norm(r.get('title') or ''), norm(entry['task'])).ratio() >= 0.75:
                return r['id']
        return None

    def add(self, entry):
        notes = [f"Встреча: «{entry['title']}», {entry['started']:%d.%m.%Y %H:%M} МСК"]
        if entry.get('due_raw'):
            notes.append(f"Срок (как прозвучал): {entry['due_raw']}")
        if entry.get('context'):
            notes.append(f"Контекст: {entry['context']}")
        notes += [f"GBrain: {entry['slug']}", f"raven:{entry['id']} session:{entry['session_id']}"]
        payload = {'title': entry['task'][:250], 'notes': '\n'.join(notes)}
        if entry.get('due'):
            payload['due'] = entry['due']
        result = self._run(['reminder-add', self.list_name], json.dumps(payload, ensure_ascii=False))
        self.existing().append({'id': result['id'], 'title': payload['title'], 'notes': payload['notes']})
        return result['id']


SINKS = {'apple-reminders': AppleRemindersSink, 'none': None}


# ---------------------------------------------------------------- GBrain MCP over ssh

async def mcp(name, args):
    if not args:
        return []
    command = 'exec env GBRAIN_SOURCE=default ~/.local/bin/gbrain serve'
    if name == 'put_page' and any(arg['slug'].startswith(TRANSCRIPT_PREFIX) for arg in args):
        # GBrain writes a second copy into its Git checkout. Require a local exclusion.
        command = (
            'repo=$(~/.local/bin/gbrain config get sync.repo_path 2>/dev/null) && '
            'test -d "$repo" && '
            f'git -C "$repo" check-ignore -q -- {TRANSCRIPT_PREFIX}probe.md && '
            f'test -z "$(git -C "$repo" ls-files -- {TRANSCRIPT_PREFIX})" && {command}'
        )
    process = await asyncio.create_subprocess_exec(
        'ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'macmini-ai', command,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        limit=32 * 1024 * 1024,
    )

    async def exchange(method, params=None, request_id=None):
        request = {'jsonrpc': '2.0', 'method': method}
        if params is not None:
            request['params'] = params
        if request_id is not None:
            request['id'] = request_id
        process.stdin.write((json.dumps(request) + '\n').encode())
        await process.stdin.drain()
        if request_id is None:
            return None
        while line := await process.stdout.readline():
            reply = json.loads(line)
            if reply.get('id') == request_id:
                return reply
        raise RuntimeError('GBrain MCP closed before responding')

    try:
        init = await asyncio.wait_for(exchange('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'raven-triage', 'version': '2'}}, 1), timeout=20)
        if 'result' not in init:
            raise RuntimeError('GBrain MCP initialization failed')
        await exchange('notifications/initialized')
        return [await asyncio.wait_for(exchange('tools/call', {'name': name, 'arguments': arg}, index), timeout=90)
                for index, arg in enumerate(args, 2)]
    finally:
        process.stdin.close()
        if process.returncode is None:
            try:
                await asyncio.wait_for(process.wait(), timeout=5)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()


# ---------------------------------------------------------------- main

def read_rows(session_ids=None):
    with sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True, timeout=10) as db:
        db.row_factory = sqlite3.Row
        cols = {r[1] for r in db.execute('PRAGMA table_info(sessions)')}
        ctx = 'meeting_context_json' if 'meeting_context_json' in cols else 'NULL AS meeting_context_json'
        rows = [dict(r) for r in db.execute(f'''SELECT id, title, started_at, ended_at, summary, summary_model, transcript_json,
            action_items_json, mode_id, {ctx} FROM sessions WHERE ended_at IS NOT NULL ORDER BY ended_at, id''')]
        modes = dict(db.execute('SELECT id, name FROM modes').fetchall())
    if session_ids:
        rows = [r for r in rows if r['id'] in session_ids]
    return rows, modes


def load_state():
    try:
        return json.loads(STATE.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {'items': {}}


def save_state(state):
    STATE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix('.tmp')
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1))
    os.replace(tmp, STATE)


async def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--dry-run', action='store_true', help='build pages and routes, write nothing (calendar cache is still refreshed)')
    parser.add_argument('--sink', default=os.environ.get('RAVEN_TODO_SINK', 'apple-reminders'), choices=sorted(SINKS))
    parser.add_argument('--session', action='append', help='only these session ids (repeatable)')
    args = parser.parse_args()

    now = datetime.now(TZ)
    events = refresh_calendar_cache()
    state = load_state()
    rows, modes = read_rows(set(args.session) if args.session else None)
    pages, routed, inbox_count = build(rows, modes, events, state, now)
    with_summary = sum(1 for r in rows if (r['summary'] or '').strip())
    log(f'sessions: {len(rows)} (with summary {with_summary}); pages: {len(pages)}; to-do: {len(routed)}; inbox: {inbox_count}; calendar events: {len(events)}')
    if args.dry_run:
        for e in routed:
            log(f"dry-run to-do: {e['slug']} ({e['started']:%d.%m})")
        return

    changed = []
    for slug, reply in zip(pages, await mcp('get_page', [{'slug': slug} for slug in pages])):
        result = reply.get('result', {})
        if 'error' in reply or (result.get('isError') and 'page_not_found' not in json.dumps(result)):
            raise RuntimeError(f'GBrain could not read {slug}')
        if pages[slug][1] not in json.dumps(result, ensure_ascii=False):
            changed.append(slug)
    failed = []
    for slug, reply in zip(changed, await mcp('put_page', [{'slug': slug, 'content': pages[slug][0]} for slug in changed])):
        if 'error' in reply or reply.get('result', {}).get('isError'):
            failed.append(slug)
    if changed and len(changed) <= 20:
        log('GBrain changed: ' + ', '.join(changed))
    managed = [slug for slug in pages if slug.startswith('action-items/raven/') or re.match(r'meetings/raven/\d{4}-\d{2}-\d{2}/', slug)]
    if not args.session:
        orphans = sorted(set(state.get('pages', [])) - set(managed))
        if orphans:
            # Soft delete (restore_page can bring them back): items from regenerated summaries.
            for slug, reply in zip(orphans, await mcp('delete_page', [{'slug': slug} for slug in orphans])):
                if 'error' in reply or reply.get('result', {}).get('isError'):
                    log(f'GBrain: could not delete orphan {slug}')
            log(f'GBrain: removed {len(orphans)} outdated pages')
        state['pages'] = managed
    log(f'GBrain: updated {len(changed) - len(failed)} of {len(pages)} pages' + (f'; failed: {failed[:5]}' if failed else ''))

    sink_cls = SINKS[args.sink]
    if sink_cls and routed:
        sink = sink_cls()
        added = 0
        for entry in routed:
            try:
                existing = sink.find(entry)
                rid = existing or sink.add(entry)
                state['items'][entry['id']].update({'reminder_id': rid, 'sink': sink.name, 'routed_at': now.isoformat(timespec='minutes')})
                added += 0 if existing else 1
                log(f"to-do: {'already there' if existing else 'added'} {entry['slug']}")
            except Exception as err:  # noqa: BLE001
                log(f"to-do: failed for {entry['slug']}: {err}")
                break
        log(f'to-do ({sink.name}): added {added}')
    save_state(state)
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    asyncio.run(main())
