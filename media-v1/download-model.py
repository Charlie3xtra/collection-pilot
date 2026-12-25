import hashlib,json,pathlib,urllib.request
root=pathlib.Path('/home/user/collection-pilot')
dest=root/'models/ggml-base.bin'
metadata=json.load(urllib.request.urlopen('https://huggingface.co/api/models/ggerganov/whisper.cpp/tree/main',timeout=30))
entry=next(x for x in metadata if x['path']=='ggml-base.bin')
expected=entry['lfs']['oid']
if dest.exists() and hashlib.sha256(dest.read_bytes()).hexdigest()==expected:
    print('Whisper model already verified')
else:
    temp=dest.with_suffix('.part')
    with urllib.request.urlopen('https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin?download=true',timeout=90) as response,temp.open('wb') as output:
        count=0
        while chunk:=response.read(1024*1024):
            count+=len(chunk)
            if count>200*1024*1024: raise ValueError('Model download limit exceeded')
            output.write(chunk)
    actual=hashlib.sha256(temp.read_bytes()).hexdigest()
    if actual!=expected: raise ValueError('Model SHA256 mismatch')
    temp.replace(dest)
    print('Whisper base model downloaded and SHA256 verified')
(root/'models/whisper-base-provenance.json').write_text(json.dumps({'repo':'ggerganov/whisper.cpp','file':'ggml-base.bin','sha256':expected}))
