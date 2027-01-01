#!/usr/bin/env bash
# Saves what was changed in engine/vendor/ as engine/patches/. Run it after every change to the engine: git keeps the
# patches, not the sources.
#   tools/patches.sh
# It compares engine/vendor/ with what tools/vendor.sh makes without patches, and checks that the new patches give
# engine/vendor/ again before it replaces the old ones. Every changed file goes into exactly one patch, by where it
# belongs; a file no pattern names goes into rest.patch, so nothing can be forgotten.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD; tmp=$root/.cache/scratch
[ -d engine/vendor ] || { echo "There is no engine/vendor/ yet: tools/vendor.sh engine makes it." >&2; exit 1; }
# Compared with other sources than it was made from, all that upstream changed between them would become a patch.
tools/vendor.sh check engine
rm -rf "$tmp"; trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/tools" "$tmp/engine/patches" .cache/upstream "$tmp/.cache"
cp tools/vendor.sh "$tmp/tools/"; ln -s "$root/.cache/upstream" "$tmp/.cache/upstream"
(cd "$tmp" && bash tools/vendor.sh engine >/dev/null); mv "$tmp/engine/vendor" "$tmp/a"; ln -s "$root/engine/vendor" "$tmp/b"
cd "$tmp"; mkdir new
{ (cd a && find . -type f); (cd b/ && find . -type f -not -path '*/.blood/*'); } | sed 's#^\./##' | grep -vxF .made-from | sort -u > files
while read -r f; do
  cmp -s "a/$f" "b/$f" && continue
  case $f in
    css/*|dom/*|base/*) n=styles;;
    layout/*) n=layout;;
    paint/*) n=paint;;
    raster/*|image/*|fonts/*) n=pictures;;
    netio/*|engine/web/loader_*|engine/web/doc_peek*|engine/web/html_frame*|engine/web/object_frames*|engine/web/page_tasks*|engine/web/fetch_*) n=loading;;
    engine/js/*|engine/web/bind_table*|engine/web/dom_weak*|engine/web/idb_paths*|engine/web/page_settle*|engine/web/html_proxy*) n=scripts;;
    engine/web/anim_*|engine/web/css_*|engine/web/observe_*|engine/web/win_vitals*|engine/web/embed_motion*|engine/web/relayout*|engine/web/geom_*) n=motion;;
    engine/web/input_*|engine/web/edit_*|engine/web/date_edit*|engine/web/field_text*|engine/web/html_inputs*|engine/web/html_sel*|engine/web/html_state*|engine/web/user_input*|engine/web/select_picker*|engine/web/dialog_desk*|engine/web/event_*|engine/web/embed_keys*|engine/web/dom_flat*|engine/web/find_page*|engine/web/select_list*|engine/web/field_ends*|engine/web/part_hit*|engine/web/wheel_ahead*|engine/web/svg_events*) n=input;;
    engine/web/nav_*|engine/web/win_*|engine/web/page_cache*|engine/web/arrive_*|engine/web/url_*|engine/web/html_submit*) n=history;;
    net/storage_news*|net/lood_storage*|engine/web/storage_*|engine/web/lood_storage*) n=storage;;
    engine/web/embed*|engine/web/host*|engine/web/page*|engine/web/canvas_context*|engine/web/inspect*) n=embed;;
    *) n=rest;;
  esac
  diff -uN --label "a/$f" --label "b/$f" "a/$f" "b/$f" >> new/$n.patch || true
done < files
cp new/*.patch engine/patches/
bash tools/vendor.sh engine >/dev/null
diff -r -x .blood -x .made-from engine/vendor "$root/engine/vendor" || { echo "The new patches don't give engine/vendor/. The old ones are still there." >&2; exit 1; }
rm -f "$root"/engine/patches/*.patch; cp new/*.patch "$root/engine/patches/"
# It has the same content as the folder just made from the new patches, so what that one says of itself is true of it.
cp engine/vendor/.made-from "$root/engine/vendor/"
echo "engine/patches/: $(ls new | wc -l) patches, $(cat new/*.patch | wc -l) lines"
