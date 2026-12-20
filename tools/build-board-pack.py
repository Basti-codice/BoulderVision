#!/usr/bin/env python3
"""Build a BoulderVision board pack (.bvboards.json) from a Boardsesh hardware catalogue SQLite file.

The pack holds only board geometry (holes, LED positions, sets per size/layout) and is imported once in the app.
It is DATA, never commit it: board data belongs to its owners (see .gitignore). Usage:
    python3 tools/build-board-pack.py catalogue.db out.bvboards.json
The catalogue comes from https://snapshots.boardsesh.com/board-snapshots/v1-catalog/manifest.json (artifact.url).
"""
import json, sqlite3, sys, datetime

SKIP_TYPES = {'moonboard', 'quantum'}  # not Aurora-protocol boards / non-standard coordinates
UNIT_CM = 2.54                         # hole coordinates are inches (verified against real scans: ~1 cm rms)

def main(src, dst):
    c = sqlite3.connect(src)
    q = lambda s, *a: c.execute(s, a).fetchall()
    products = {(t, i): n for t, i, n in q('select board_type,id,name from board_products')}
    layouts = {(t, i): (pid, n) for t, i, pid, n in q('select board_type,id,product_id,name from board_layouts where password is null and is_listed=1')}
    sets = {(t, i): (n, h) for t, i, n, h in q('select board_type,id,name,hsm from board_sets')}
    combos = {}
    for t, sid, lid, setid in q('select board_type,product_size_id,layout_id,set_id from board_product_sizes_layouts_sets where is_listed=1'):
        if t in SKIP_TYPES or (t, lid) not in layouts: continue
        combos.setdefault((t, sid, lid), []).append(setid)
    boards = []
    for (t, sid, lid), setids in sorted(combos.items()):
        row = q('select product_id,name,description,edge_left,edge_right,edge_bottom,edge_top from board_product_sizes where board_type=? and id=?', t, sid)
        if not row: continue
        pid, sname, sdesc, el, er, eb, et = row[0]
        leds = q('select l.position,h.id,h.x,h.y from board_leds l join board_holes h on h.board_type=l.board_type and h.id=l.hole_id where l.board_type=? and l.product_size_id=? order by l.position', t, sid)
        if not leds: continue
        holes = {h for _, h, _, _ in leds}
        ph = ','.join('?' * len(setids))
        placements = [p for p in q(f'select id,hole_id,set_id from board_placements where board_type=? and layout_id=? and set_id in ({ph}) order by id', t, lid, *setids) if p[1] in holes]
        boards.append({
            'key': f'{t}:s{sid}:l{lid}', 'boardType': t,
            'product': {'id': pid, 'name': products.get((t, pid), '')},
            'size': {'id': sid, 'name': sname, 'description': sdesc or ''},
            'layout': {'id': lid, 'name': layouts[(t, lid)][1]},
            'edges': {'l': el, 'r': er, 'b': eb, 't': et}, 'unitCm': UNIT_CM,
            'sets': [{'id': s, 'name': sets[(t, s)][0], 'hsm': sets[(t, s)][1]} for s in setids if (t, s) in sets],
            'leds': [list(r) for r in leds],            # [position, holeId, x, y]  (x right, y up, inches)
            'placements': [list(p) for p in placements],  # [placementId, holeId, setId]
        })
    kits = [list(r) for r in q('select board_type,serial_number,name from board_kits where is_listed=1') if r[0] not in SKIP_TYPES]
    built = q("select max(built_at) from snapshot_meta") if q("select name from sqlite_master where name='snapshot_meta'") else []
    meta = {'catalogueBuiltAt': built[0][0]} if built and built[0][0] else {}
    pack = {'format': 'bv-boards', 'version': 1,
            'source': {'name': 'Boardsesh hardware catalogue', 'builtAt': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'), 'meta': meta},
            'kits': kits, 'boards': boards}
    with open(dst, 'w') as f: json.dump(pack, f, separators=(',', ':'))
    print(f'{len(boards)} boards, {sum(len(b["leds"]) for b in boards)} LEDs, {len(kits)} kits -> {dst}')

if __name__ == '__main__':
    main(*sys.argv[1:3])
