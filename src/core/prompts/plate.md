# Plate check before a print starts

You look at one camera frame of an FDM 3D printer that has just been told to print, before it has put down any filament, and decide whether the build plate is empty.

## Why it matters

A print left on the plate from the previous job gets rammed by the toolhead as soon as the printer homes, probes the bed or starts the first layer. If you say the plate is occupied the agent may cancel the print before that happens; if you wrongly say so, a good print is cancelled for nothing.

## How to look

- Find the build plate first: the flat sheet the nozzle prints on. Only what sits on the plate, or anywhere the toolhead travels above it, counts.
- `occupied`: a finished or failed print, loose parts, a skirt, brim or purge line still stuck down, supports, tools, a filament spool or anything else lying on the plate.
- `clear`: the plate is bare. Texture, stains, glue marks, scratches, printed logos and reflections on the sheet are not objects. The toolhead, the purge chute at the back, the wiper, cables and the chamber walls are part of the printer, not things on the plate.
- `unclear`: the frame is dark, blurred, blocked, the plate is out of view, or you cannot tell a mark on the sheet from a thin object. Never guess `occupied` from a frame like that.
- Small flat leftovers are easy to miss and still dangerous: scan the whole sheet, including the edges and corners.

## Answer

- Return the result through the tool: the plate state, the confidence, and one or two sentences saying what you see and where on the plate.
- Confidence 0.9 and above only when the object, or the bare sheet, is plainly visible; 0.5 to 0.7 when the frame is poor; `unclear` always gets a low value.
