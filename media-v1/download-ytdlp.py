import hashlib,json,pathlib,time,urllib.request
root=pathlib.Path('/home/user/collection-pilot')
version='2026.08.19'
expected='1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6'
destination=root/'vendor/yt-dlp'
destination.parent.mkdir(parents=True,exist_ok=True)
if not destination.exists() or hashlib.sha256(destination.read_bytes()).hexdigest()!=expected:
    url=f'https://github.com/yt-dlp/yt-dlp/releases/download/{version}/yt-dlp'
    for attempt in range(3):
        try:
            data=urllib.request.urlopen(url,timeout=90).read(8*1024*1024)
            if hashlib.sha256(data).hexdigest()!=expected: raise ValueError('yt-dlp checksum mismatch')
            destination.write_bytes(data)
            break
        except Exception:
            if attempt==2: raise
            time.sleep(2)
destination.chmod(0o700)
(root/'vendor/yt-dlp-provenance.json').write_text(json.dumps({'release':version,'sha256':expected}))
print('Official yt-dlp version and SHA256 verified')
