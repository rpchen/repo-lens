"""Emit one regular member from a zip/tar archive. No extraction or writes."""
import stat
import sys
import tarfile
import zipfile

MAX = 50 * 1024 * 1024
if len(sys.argv) != 3:
    raise SystemExit(2)
archive, name = sys.argv[1:]
if not name or name.startswith('/') or '\\' in name or any(x in ('', '.', '..') for x in name.split('/')):
    raise SystemExit('unsafe archive member')
if zipfile.is_zipfile(archive):
    with zipfile.ZipFile(archive) as z:
        matches = [x for x in z.infolist() if x.filename == name and not x.is_dir()]
        mode = matches[0].external_attr >> 16 if len(matches) == 1 else 0
        if len(matches) != 1 or matches[0].file_size > MAX or stat.S_ISLNK(mode):
            raise SystemExit('missing, duplicate or oversized member')
        data = z.read(matches[0])
elif tarfile.is_tarfile(archive):
    with tarfile.open(archive) as t:
        matches = [x for x in t.getmembers() if x.name == name and x.isfile()]
        if len(matches) != 1 or matches[0].size > MAX:
            raise SystemExit('missing, duplicate or oversized member')
        data = t.extractfile(matches[0]).read(MAX + 1)
else:
    raise SystemExit('unsupported archive format')
if len(data) > MAX:
    raise SystemExit('oversized member')
sys.stdout.buffer.write(data)
