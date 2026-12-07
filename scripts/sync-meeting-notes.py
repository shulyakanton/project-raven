#!/usr/bin/env python3
"""Copy finished Raven notes and transcripts to the canonical GBrain."""
import argparse
import asyncio
from collections import defaultdict
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sqlite3
from zoneinfo import ZoneInfo

DB = Path.home() / 'Library/Application Support/project-raven/data/raven.db'
TZ = ZoneInfo('Europe/Moscow')
HEADINGS = re.compile(r'^ {0,3}(#{1,6})[ \t]+(.+)$', re.MULTILINE)
ACTION_SECTIONS = {'action items', 'задачи', 'задачи и ответственные', 'действия', 'поручения'}
TRANSCRIPT_PREFIX = 'archive/raven/transcripts/'


def candidates(summary):
    headings = list(HEADINGS.finditer(summary))
    for index, heading in enumerate(headings):
        if heading[2].strip(' *:#').casefold() not in ACTION_SECTIONS:
            continue
        end = next((h.start() for h in headings[index + 1:] if len(h[1]) <= len(heading[1])), len(summary))
        for item in re.findall(r'^(?:[-*+]|\d+[.)])[ \t]+(.+(?:\n[ \t]+[^\n]+)*)', summary[heading.end():end], re.MULTILINE):
            item = ' '.join(item.split())
            if not re.match(r'^(?:нет\b|не (?:было|зафиксировано|названо)\b|none\b|no action items\b)', item.casefold()):
                yield item


def transcript_lines(raw):
    for entry in json.loads(raw):
        speech = entry['text'].strip()
        if not speech or entry.get('isFinal') is False:
            continue
        at = datetime.fromtimestamp(entry['timestamp'] / 1000, TZ)
        name = 'Я' if entry['source'] == 'mic' else entry.get('speakerName') or entry.get('speakerId') or 'Собеседник'
        quote = '\n> '.join(speech.splitlines())
        yield f"> {at:%H:%M:%S} {' '.join(name.split())}: {quote}"


def page(title, day, tag, content, kind='meeting', extra=''):
    content += '\n'
    digest = hashlib.sha256((extra + content).encode()).hexdigest()
    markdown = f'---\ntitle: {json.dumps(title, ensure_ascii=False)}\ntype: {kind}\ndate: {day}\ntags: [{tag}]\nraven_digest_hash: {digest}\n{extra}---\n\n{content}'
    return markdown, digest


def read_pages():
    with sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True, timeout=5) as db:
        rows = db.execute('''SELECT id, title, ended_at, summary, transcript_json FROM sessions
            WHERE ended_at IS NOT NULL ORDER BY ended_at, id''').fetchall()
    days = defaultdict(list)
    pages = {}
    transcript_count = 0
    for session_id, title, ended, summary, raw in rows:
        at = datetime.fromtimestamp(ended / 1000, TZ)
        day = at.date().isoformat()
        name = ' '.join((title or 'Встреча').split())
        lines = list(transcript_lines(raw))
        slug = None
        if lines:
            slug = f'{TRANSCRIPT_PREFIX}{session_id}'
            content = '\n\n'.join([f'Дневная сводка: [[meetings/raven/{day}]]', 'Время реплик указано по Москве.', *lines])
            pages[slug] = page(f'Транскрипт Raven {day} {at:%H:%M} - {name}', day, 'raven-transcript', content,
                               kind='transcript', extra='embed_skip: {reason: private_transcript}\n')
            transcript_count += 1
        days[day].append((session_id, name, at, (summary or '').strip(), slug))
    ready_count = 0
    task_count = 0
    for day, sessions in sorted(days.items()):
        ready = [s for s in sessions if s[3]]
        transcripts = [f'- {at:%H:%M} {name} - [[{slug}]]' for _, name, at, _, slug in sessions if slug]
        if not ready and not transcripts:
            continue
        title = f'Встречи Raven {day}'
        tasks = [f'- {item} (встреча {at:%H:%M} «{name}»)' for _, name, at, summary, _ in ready for item in candidates(summary)]
        body = [f'Готовых саммари: {len(ready)}. Встреч без саммари: {len(sessions) - len(ready)}.', '## Кандидаты в задачи', '\n'.join(tasks) or 'Явных задач в саммари нет.']
        if transcripts:
            body.extend(['## Транскрипты', '\n'.join(transcripts)])
        if ready:
            body.append('## Саммари встреч')
        for session_id, name, at, summary, _ in ready:
            nested = HEADINGS.sub(lambda m: '#' * min(6, len(m[1]) + 2) + ' ' + m[2], summary)
            body.extend([f'### {at:%H:%M} {name}', f'ID сессии Raven: `{session_id}`', nested])
        content = '\n\n'.join(body).replace('\u2014', '-')
        pages[f'meetings/raven/{day}'] = page(title, day, 'raven-meeting', content)
        ready_count += len(ready)
        task_count += len(tasks)
    return pages, ready_count, len(rows) - ready_count, task_count, transcript_count


async def mcp(name, args):
    if not args:
        return []
    command = 'exec env GBRAIN_SOURCE=default gbrain serve'
    if name == 'put_page' and any(arg['slug'].startswith(TRANSCRIPT_PREFIX) for arg in args):
        # GBrain writes a second copy into its Git checkout. Require a local exclusion.
        command = (
            'repo=$(gbrain config get sync.repo_path 2>/dev/null) && '
            'test -d "$repo" && '
            f'git -C "$repo" check-ignore -q -- {TRANSCRIPT_PREFIX}probe.md && '
            f'test -z "$(git -C "$repo" ls-files -- {TRANSCRIPT_PREFIX})" && {command}'
        )
    process = await asyncio.create_subprocess_exec(
        'ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', 'macmini-ai', command,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        limit=16 * 1024 * 1024,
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
        init = await asyncio.wait_for(exchange('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'raven-notes', 'version': '1'}}, 1), timeout=15)
        if 'result' not in init:
            raise RuntimeError('GBrain MCP initialization failed')
        await exchange('notifications/initialized')
        return [await asyncio.wait_for(exchange('tools/call', {'name': name, 'arguments': arg}, index), timeout=50)
                for index, arg in enumerate(args, 2)]
    finally:
        process.stdin.close()
        if process.returncode is None:
            try:
                await asyncio.wait_for(process.wait(), timeout=2)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dry-run', action='store_true', help='Read Raven and report counts without contacting GBrain')
    args = parser.parse_args()
    pages, ready, pending, tasks, transcripts = read_pages()
    print(f'Готовых саммари: {ready}. Без саммари: {pending}. Кандидатов: {tasks}. Транскриптов: {transcripts}.')
    if args.dry_run or not pages:
        return
    changed = []
    for slug, reply in zip(pages, await mcp('get_page', [{'slug': slug} for slug in pages])):
        result = reply.get('result', {})
        if 'error' in reply or (result.get('isError') and 'page_not_found' not in json.dumps(result)):
            raise RuntimeError(f'GBrain could not read {slug}')
        if pages[slug][1] not in json.dumps(result):
            changed.append(slug)
    for slug, reply in zip(changed, await mcp('put_page', [{'slug': slug, 'content': pages[slug][0]} for slug in changed])):
        if 'error' in reply or reply.get('result', {}).get('isError'):
            raise RuntimeError(f'GBrain could not save {slug}')
    for slug, reply in zip(changed, await mcp('get_page', [{'slug': slug} for slug in changed])):
        if pages[slug][1] not in json.dumps(reply.get('result', {})):
            raise RuntimeError(f'GBrain did not return the saved version of {slug}')
    print(f'GBrain: обновлено {len(changed)} из {len(pages)} страниц.')


if __name__ == '__main__':
    asyncio.run(main())
