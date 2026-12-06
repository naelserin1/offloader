#!/usr/bin/env bash
# Genera los archivos de prueba en test/fixtures/media/ (ignorado por git):
# un MP4 directo, un HLS con dos calidades, un DASH, un HLS cifrado, una película
# con dos pistas de audio y unos documentos de mentira. Todo sintético, con ffmpeg.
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

# Una película con dos pistas de audio, español e inglés. Las pistas se distinguen
# por su frecuencia de muestreo (44100 y 48000 Hz): así una prueba sabe cuál se bajó.
mkdir -p "$OUT/multi"
HLS=(-f hls -hls_time 2 -hls_playlist_type vod)
ffmpeg -v error -y -f lavfi -i "testsrc2=size=640x360:rate=25:duration=6" "${X264[@]}" -b:v 800k -an \
  "${HLS[@]}" -hls_segment_filename "$OUT/multi/v_%03d.ts" "$OUT/multi/video.m3u8"
ffmpeg -v error -y -f lavfi -i "sine=frequency=440:sample_rate=44100:duration=6" -c:a aac \
  "${HLS[@]}" -hls_segment_filename "$OUT/multi/es_%03d.ts" "$OUT/multi/audio_es.m3u8"
ffmpeg -v error -y -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=6" -c:a aac \
  "${HLS[@]}" -hls_segment_filename "$OUT/multi/en_%03d.ts" "$OUT/multi/audio_en.m3u8"
cat > "$OUT/multi/master.m3u8" <<'EOF'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Español",LANGUAGE="es",DEFAULT=YES,AUTOSELECT=YES,URI="audio_es.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="audio_en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=950000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"
video.m3u8
EOF

# Documentos de mentira. Lo que Offloader comprueba de un documento es cómo empieza,
# no que se pueda abrir. Pesan unos 400 KB para que por /slow/ tarden unos segundos.
mkdir -p "$OUT/docs"
printf '%%PDF-1.4\n' > "$OUT/docs/apuntes.pdf"
head -c 400000 /dev/zero | tr '\0' 'a' >> "$OUT/docs/apuntes.pdf"
printf '\n%%%%EOF\n' >> "$OUT/docs/apuntes.pdf"
cp "$OUT/docs/apuntes.pdf" "$OUT/docs/esquema.pdf"
printf 'PK\003\004' > "$OUT/docs/tema-1.pptx"
head -c 300000 /dev/urandom >> "$OUT/docs/tema-1.pptx"

echo "Fixtures en $OUT:"
du -sh "$OUT/clip.mp4" "$OUT/hls" "$OUT/dash" "$OUT/hls-aes" "$OUT/multi" "$OUT/docs"
