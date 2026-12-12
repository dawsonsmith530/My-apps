#!/usr/bin/env python3
"""Add a recipe to FORM with its full ingredients, per-serving macros and portion data.

Usage:  python3 tools/add_recipe.py recipe.json [--dry-run]

recipe.json:
{
  "name": "Blueberry Protein Pancakes",
  "type": "b",                      // b = breakfast, m = lunch/dinner, s = snack
  "source": "Creator name",         // shown as "From ..."
  "url": "https://...",             // optional, adds an "Original recipe" link
  "time": "25 min",                 // shown on the card
  "makes": 2,                       // servings the full batch makes
  "new_foods": [                    // only for foods not already in FORM's table
    {"key": "bluebs", "name": "Blueberries, fresh", "search": "blueberries", "per100g": [57, 0.7, 14.5, 0.3]}
  ],
  "ingredients": [
    {"text": "1 cup cottage cheese", "food": "cottage", "grams": 226, "role": "p"}
  ],
  "steps": ["Blend the cottage cheese and eggs...", "..."]
}

role: "p" = main protein, "c" = main carb, "f" = main fat. These are sized to your
targets in the meal builder. Anything else (or no role) is a fixed amount per serving.
grams: the amount in the full batch. The tool divides by "makes" for per-serving values.
Everything is written into lift-log/index.html. Run with --dry-run to check first.
"""
import json, re, sys

APP = 'lift-log/index.html'

def load_app(path):
    return open(path, encoding='utf-8').read()

def food_table(h):
    a = h.index('const FD={'); b = h.index('\n};', a)
    out = {}
    for m in re.finditer(r"^\s*(\w+):\{n:'([^']*)',s:'([^']*)',m:\[([^\]]*)\](.*)$", h[a:b], re.M):
        key, name, search, mm, rest = m.groups()
        u = re.search(r"u:'(\w+)',g:([\d.]+)", rest)
        out[key] = {'name': name, 'm': [float(x) for x in mm.split(',')],
                    'u': u.group(1) if u else None, 'g': float(u.group(2)) if u else None}
    return out

def js(v):
    return json.dumps(v, ensure_ascii=False)

def sq(v):
    return "'" + str(v).replace('\\', '\\\\').replace("'", "\\'") + "'"

def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    dry = '--dry-run' in sys.argv
    if len(args) != 1:
        sys.exit(__doc__)
    spec = json.load(open(args[0], encoding='utf-8'))
    h = load_app(APP)
    name = spec['name']
    if re.search(r"\{ty:\W\w\W,n:\W" + re.escape(name) + r"\W", h):
        sys.exit(f'"{name}" is already in FORM. Pick a different name.')

    # 1. new foods go into the per-100 g table first
    if spec.get('new_foods'):
        lines = ''
        for f in spec['new_foods']:
            if f"  {f['key']}:{{" in h:
                sys.exit(f"food key '{f['key']}' already exists")
            p = f['per100g']
            lines += f"\n  {f['key']}:{{n:{sq(f['name'])},s:{sq(f['search'])},m:[{', '.join(str(x) for x in p)}],t:[],lo:0,hi:200}},"
        close = h.index('\n};', h.index('const FD={'))
        h = h[:close] + lines + h[close:]
    FD = food_table(h)

    makes = float(spec['makes'])
    tot = [0.0, 0.0, 0.0, 0.0]
    parts, ing_text, warn = [], [], []
    for it in spec['ingredients']:
        key = it['food']
        if key not in FD:
            sys.exit(f"unknown food key '{key}' in ingredient: {it['text']}. Add it under new_foods.")
        d = FD[key]
        g = float(it['grams'])
        for i in range(4):
            tot[i] += d['m'][i] * g / 100.0
        role = it.get('role')
        per_serv_g = g / makes
        if d['u']:   # counted foods (eggs, tortillas, bagels...) store pieces
            amt = round(per_serv_g / d['g'], 2)
        else:
            amt = round(per_serv_g, 1)
        if role in ('p', 'c', 'f'):
            parts.append(f"['{role}',{js(key)},{amt}]")
        else:
            parts.append(f"['x',{js(key)},{amt}]")
        ing_text.append(it['text'])

    roles = {p[1:4] for p in parts}
    for need in ("'p'", "'c'", "'f'"):
        if need not in roles:
            warn.append(f"no ingredient has role {need.strip(chr(39))}; the meal builder needs one protein, one carb and one fat")

    ps = [round(tot[0] / makes), round(tot[1] / makes, 1), round(tot[2] / makes, 1), round(tot[3] / makes, 1)]
    if ps[0] < 1:
        sys.exit('total calories came out at zero: check the grams')

    t = spec.get('type', 'm')
    how = ' '.join(spec.get('steps', []))[:400]
    entry = (f"{{ty:{js(t)},n:{js(name)},src:{js(spec.get('source', ''))}"
             + (f",url:{js(spec['url'])}" if spec.get('url') else '')
             + f",t:{js(spec.get('time', ''))}"
             + f",\n  parts:[{','.join(parts)}],\n  how:{js(how)}}}")
    rx = (f" {js(name)}:{{sv:{int(makes) if makes == int(makes) else makes},\n"
          f"  ing:[{','.join(js(x) for x in ing_text)}],\n"
          f"  steps:[{','.join(js(x) for x in spec.get('steps', []))}]}},\n")
    pse = f" {js(name)}:[{ps[0]},{ps[1]},{ps[2]},{ps[3]}],\n"

    # 2. insert into the three lists
    anchor = "];\n// full recipes kept in the app"
    assert h.count(anchor) == 1, 'MB_R end not found'
    h = h.replace(anchor, ",\n " + entry + anchor)
    anchor = "const MB_RX={\n"
    assert h.count(anchor) == 1
    h = h.replace(anchor, anchor + rx)
    anchor = "const MB_PS={\n"
    assert h.count(anchor) == 1
    h = h.replace(anchor, anchor + pse)

    print(f"{name}: makes {makes:g}")
    print(f"  per serving: {ps[0]} cal, {ps[1]} g protein, {ps[2]} g carbs, {ps[3]} g fat")
    print(f"  whole batch: {round(tot[0])} cal")
    for w in warn:
        print('  WARNING:', w)
    if dry:
        print('  dry run: nothing written')
        return
    open(APP, 'w', encoding='utf-8').write(h)
    print('  added to', APP)

if __name__ == '__main__':
    main()
