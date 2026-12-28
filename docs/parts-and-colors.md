# Parts and colors

## In the design

- `colors` lists the filament colors as a name and a hex value. `parts` lists the pieces to print as a name and a color number.
- Each operation may have a `part` (left out when there is one part) and a `color` (left out when it is the color of its part). Numbers count from 1. A cut has no color.
- A design with one part and no colors has none of these fields and is saved, built and hashed exactly as before.
- Each part has coordinates of its own. The app puts the parts on the plates, so the AI never has to leave room for the others.
- Where operations overlap, the later one decides the color.
- Action `paint` colors the material inside a shape and leaves the solid as it is. With `follow`, words and logos wrap a round body and stay level with its surface.

## In the builder

`build-cad.py` first builds each part as one solid, the same way as a plain model. Then it divides that solid by color with exact cuts, so the pieces meet without a gap and nothing is there twice. A color that would not show is reported with code `color`, and its shape stays.

A colored model saves one more file, `.mesh`: a small description and the triangles of each piece, each part around its own middle. The hash of a model counts its colors but not their hex values, so another shade reuses the same files.

## In the Bambu Studio file

`src/bambu-file.js` writes the 3MF on request from the `.mesh`, with the colors of that moment. Older models have no `.mesh` and are written from their STL as one part.

- Each part is an object. Each color in it is a piece with its own filament number.
- The file is set up for a **Bambu Lab X2D with a 0.4 mm nozzle and AMS**, 0.20 mm layers and PLA Basic. It names Bambu Studio's own presets, which supply every other setting.
- A plate with several filaments needs a tower of 29 to 55 mm, 15 mm from the edge. `src/plate-room.js` works out its size and place, and `lay_out` in `build-cad.py` leaves room at the back or beside a long part. A model that leaves no room gets a note instead of a file.
- `src/overhangs.js` looks at every part before the file is written. When a surface sticks out more than 3 mm, or spans more than 20 mm, with nothing below it, the file turns on automatic tree supports. Parts on the same plates that stand without them stay free.
- `src/purge.js` works out how much filament is flushed between two colors, with Bambu Lab's own measurements and formula. A file without these numbers opens with "Partial purging volume set to 0", and colors can mix.
- Several plates follow Bambu Studio's grid: 1.2 plate widths apart, as many columns as the square root of the count, rounded up.
- To support another printer, change `printer` at the top of that file and `BED` in `build-cad.py`, and read the names from `resources/profiles/BBL` in the Bambu Studio source.

## Checks

- `npm test` covers the design format and the contents of the 3MF.
- `node e2e/shapes.mjs` builds the shapes whose names start with `color-` or `parts-` and checks that every piece is closed and that the pieces add up to the part.
- A color that only shows on another side, such as words on the underside of a lid, gets its own picture in the check of the finished model. In the preview, Turn over shows that side.
- `node lab/parts.mjs` opens a colored project and an older plain one in a browser, recolors, downloads, and saves pictures.
- `node e2e/plate-room.mjs` lays out hundreds of sets of parts and checks that the tower never touches one.
- `node e2e/bambu.mjs` lets Bambu Studio itself open and slice sample files, and checks the objects, plates and filament colors it found.
- `.github/workflows/checks.yml` runs all of these on every pull request.

## Still to prove

A real print. The checks end at Bambu Studio slicing the file.
