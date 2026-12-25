#!/bin/sh
set -eu
umask 077
ROOT=/home/user/collection-pilot
mkdir -p "$ROOT/vendor" "$ROOT/models"
if [ ! -d "$ROOT/vendor/whisper.cpp/.git" ]; then
  git init "$ROOT/vendor/whisper.cpp"
  git -C "$ROOT/vendor/whisper.cpp" remote add origin https://github.com/ggml-org/whisper.cpp.git
  git -C "$ROOT/vendor/whisper.cpp" fetch --depth 1 origin 231638a0717b7822784297e5980965ffcec05810
  git -C "$ROOT/vendor/whisper.cpp" checkout --detach FETCH_HEAD
fi
git -C "$ROOT/vendor/whisper.cpp" rev-parse HEAD > "$ROOT/vendor/whisper-source-commit.txt"
cmake -S "$ROOT/vendor/whisper.cpp" -B "$ROOT/vendor/whisper.cpp/build" -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF
cmake --build "$ROOT/vendor/whisper.cpp/build" --config Release -j 2 --target whisper-cli
python3 "$ROOT/media-v1/download-model.py"
python3 "$ROOT/media-v1/download-ytdlp.py"
python3 - <<'PY'
import json,pathlib
root=pathlib.Path('/home/user/collection-pilot')
config={'ytdlp':str(root/'vendor/yt-dlp'),'max_video_mb':350,'max_seconds':1800,'frame_count':8,'browser_profiles':{'bilibili':str(root/'headless-profile'),'douyin':str(root/'douyin-profile')},'transcriber':{'name':'whisper.cpp/base (local CPU)','model':str(root/'models/ggml-base.bin'),'timeout_seconds':1800,'argv':[str(root/'vendor/whisper.cpp/build/bin/whisper-cli'),'-m','{model}','-f','{audio}','-l','auto','-t','4','-otxt','-of','{output}']}}
(root/'media-config.json').write_text(json.dumps(config,indent=2))
PY
printf 'Media preparation runtime ready.\n'
