#!/usr/bin/env bash
# Genera los vídeos de prueba en test/fixtures/media/ (ignorado por git):
# un MP4 directo, un HLS con dos calidades y un DASH. Todo sintético, con ffmpeg.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT=test/fixtures/media
rm -rf "$OUT"
mkdir -p "$OUT/hls" "$OUT/dash"

SRC=(-f lavfi -i "testsrc2=size=640x360:rate=25:duration=6"
     -f lavfi -i "sine=frequency=440:duration=6")
X264=(-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 50 -keyint_min 50 -sc_threshold 0)

# MP4 directo. Tiene que pasar de 256 KB, que es el mínimo que Offloader considera un vídeo.
ffmpeg -v error -y "${SRC[@]}" "${X264[@]}" -b:v 900k -c:a aac -movflags +faststart "$OUT/clip.mp4"

# HLS: lista maestra con dos variantes (360p y 180p).
ffmpeg -v error -y "${SRC[@]}" \
  -filter_complex "[0:v]split=2[hi][tmp];[tmp]scale=320:180[lo]" \
  -map "[hi]" -map 1:a -map "[lo]" -map 1:a \
  "${X264[@]}" -b:v:0 800k -b:v:1 300k -c:a aac \
  -f hls -hls_time 2 -hls_playlist_type vod \
  -hls_segment_filename "$OUT/hls/v%v_%03d.ts" \
  -master_pl_name master.m3u8 -var_stream_map "v:0,a:0 v:1,a:1" \
  "$OUT/hls/v%v.m3u8"

# DASH.
ffmpeg -v error -y "${SRC[@]}" "${X264[@]}" -b:v 800k -c:a aac \
  -f dash -seg_duration 2 -use_template 1 -use_timeline 1 \
  "$OUT/dash/manifest.mpd"

# HLS cifrado con AES-128 estándar. El servidor de pruebas lo sirve bajo
# /private/, que exige una cookie de sesión: es el caso de una plataforma de
# cursos (manifiesto sin extensión, clave protegida por la sesión).
mkdir -p "$OUT/hls-aes"
head -c 16 /dev/urandom > "$OUT/hls-aes/key.bin"
printf '%s\n%s\n' "/private/media/hls-aes/key.bin" "$OUT/hls-aes/key.bin" > "$OUT/hls-aes/key.info"
ffmpeg -v error -y "${SRC[@]}" "${X264[@]}" -b:v 800k -c:a aac \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_key_info_file "$OUT/hls-aes/key.info" \
  -hls_segment_filename "$OUT/hls-aes/seg_%03d.ts" \
  "$OUT/hls-aes/index.m3u8"
rm "$OUT/hls-aes/key.info"
cat > "$OUT/hls-aes/master.m3u8" <<'EOF'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=950000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"
/private/media/hls-aes/index.m3u8
EOF

echo "Fixtures en $OUT:"
du -sh "$OUT/clip.mp4" "$OUT/hls" "$OUT/dash" "$OUT/hls-aes"
