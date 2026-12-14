import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]


def build_release():
    version = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))['version']
    target = root / 'dist' / f'public-api-checkin-v{version}.zip'
    target.parent.mkdir(exist_ok=True)
    files = [root / name for name in ('manifest.json', 'background.js', 'LICENSE', 'NOTICE')]
    for pattern in ('_locales/*/messages.json', 'icons/*.png', 'lib/**/*.js',
                    'popup/*.html', 'popup/*.css', 'popup/*.js'):
        files.extend(root.glob(pattern))

    # Replace the previous build only after the new archive passes its CRC check.
    with TemporaryDirectory(dir=target.parent) as directory:
        temporary = Path(directory) / target.name
        with ZipFile(temporary, 'w', ZIP_DEFLATED, compresslevel=9) as archive:
            for path in sorted(files):
                relative = path.relative_to(root)
                if any(part.startswith('.') for part in relative.parts):
                    continue
                if path.resolve() != path:
                    raise ValueError(f'Unexpected symlink: {relative}')
                archive.write(path, relative)
        with ZipFile(temporary) as archive:
            bad_file = archive.testzip()
            if bad_file is not None:
                raise ValueError(f'CRC check failed: {bad_file}')
        temporary.replace(target)
    return target


parser = argparse.ArgumentParser()
parser.add_argument('--release', action='store_true', help='Build a versioned extension ZIP in dist/')
if parser.parse_args().release:
    print(build_release())
    raise SystemExit(0)

target = root.parent / 'public-api-checkin.zip'
with ZipFile(target, 'w', ZIP_DEFLATED) as archive:
    for path in sorted(root.rglob('*')):
        relative = path.relative_to(root)
        if not path.is_file() or any(part in {'artifacts', 'dist', 'node_modules', '.git', '__pycache__', 'tests', 'scripts'} for part in relative.parts):
            continue
        if path.name in {'.DS_Store', '.gitignore', 'AGENTS.md', 'package.json', 'package-lock.json'}:
            continue
        archive.write(path, Path(root.name) / relative)
print(target)
