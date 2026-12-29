"""Publish verified project observations from the trusted deployment host.

The release driver supplies *its own* successful log files and an existing SQL
executor. No shell, admin credential or raw log access belongs in the web app.
Recorded time is the receipt's timestamp, not a developer's time of work.
"""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat
from uuid import NAMESPACE_URL, UUID, uuid5


def proof(text):
    if re.search(r"^(RESTORING|ROLLBACK|Traceback|RELEASE_FAILED)\b", text, re.M):
        return None
    matches = re.findall(r"^RELEASE_OK ([\da-f]{64})(?: [\da-f]{40})?$", text, re.M)
    if len(matches) != 1:
        return None
    before = text.split("RELEASE_OK ", 1)[0]
    ready = re.findall(r"^TLS READY ([\da-f]{16,64})(?: |$)", before, re.M)
    if not ready or not matches[0].startswith(ready[-1]):
        return None
    return matches[0]


def observation(path):
    # Only root-owned private regular files, never links or world-writable
    # uploads. Both metadata and bytes come from the same opened descriptor.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        meta = os.fstat(source.fileno())
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != 0 or
                meta.st_mode & 0o077 or meta.st_nlink != 1 or meta.st_size > 1024 * 1024):
            raise ValueError("untrusted or oversized deployment receipt")
        digest = proof(source.read(meta.st_size).decode("utf8", errors="replace"))
        if not digest or os.fstat(source.fileno()).st_mtime_ns != meta.st_mtime_ns:
            raise ValueError("missing, changed or rolled-back deployment receipt")
        when = datetime.fromtimestamp(meta.st_mtime, timezone.utc)
        if when > datetime.now(timezone.utc):
            raise ValueError("future observation")
        return when.isoformat(timespec="milliseconds").replace("+00:00", "Z"), digest


def record(query, *, root, files, org, project, repo, repository_id):
    org, project = str(UUID(org)), str(UUID(project))
    if not re.fullmatch(r"[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+", repo):
        raise ValueError("repository name")
    if type(repository_id) is not int or not 0 < repository_id <= 2**53 - 1:
        raise ValueError("repository id")
    if not files or len(files) > 100:
        raise ValueError("receipt count")
    values = []
    for name in files:
        if not re.fullmatch(r"[a-zA-Z0-9_-]+\.log", name):
            raise ValueError("invalid log name")
        timestamp, digest = observation(Path(root) / name)
        fields = dict(observedAt=timestamp, repositoryId=repository_id,
                      repo=repo.lower(), htmlDigest=digest, source="verified-https-release")
        payload = json.dumps(fields, sort_keys=True, separators=(",", ":"))
        key = uuid5(NAMESPACE_URL, f"release-observation/{org}/{project}/{payload}")
        # The identifiers are UUIDs, and every field above comes from a
        # restricted alphabet. Never interpolate an arbitrary log line.
        if "'" in payload:
            raise ValueError("invalid receipt")
        values.append(f"('{key}','{org}','system','deployment.verified',"
                      f"'repository_release','{project}','{payload}'::jsonb)")
    return query('with inserted as (insert into audit_logs '
                 '(id,organization_id,actor_type,action,entity_type,entity_id,"after") values '
                 + ",".join(values) + ' on conflict (id) do nothing returning id) '
                 'select count(*) from inserted;')
