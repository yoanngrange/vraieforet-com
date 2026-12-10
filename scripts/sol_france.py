"""
sol_france.py — Précalcule le sol SoilGrids (ISRIC) pour la France métropolitaine.

Produit data/sol-france.tif, lu directement par le calculateur de haie (js/haie.js)
via des requêtes HTTP Range : plus besoin des services ISRIC pour les tracés en France
(ils restent utilisés en secours hors de la zone couverte).

Source : fichiers publics SoilGrids v2 (https://files.isric.org/soilgrids/latest/data/),
lus avec GDAL (pas l'API REST, faite pour des requêtes ponctuelles).

Sortie : GeoTIFF « COG », EPSG:4326, uint8, 6 bandes entrelacées par pixel, tuiles
128×128 en deflate sans prédicteur (format attendu par le lecteur de js/haie.js) :
  1 argile %   2 sable %   3 limon %   (moyennes 0–30 cm pondérées par épaisseur)
  4 pH (eau) × 10   5 carbone organique g/kg   6 éléments grossiers % volume
  255 = pas de donnée.

Prérequis : GDAL (brew install gdal) et uv.
Usage    : uv run --with rasterio --with numpy scripts/sol_france.py [dossier_brut]
"""

import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import rasterio

BBOX = (-5.3, 41.2, 9.7, 51.3)  # France métropolitaine + Corse (lon/lat)
RES = (0.003, 0.00225)          # ≈ 230 m × 250 m à 46° N, proche de la maille SoilGrids (250 m)
PROPS = ["clay", "sand", "silt", "phh2o", "soc", "cfvo"]
DEPTHS = {"0-5cm": 5, "5-15cm": 10, "15-30cm": 15}
SRC = "/vsicurl/https://files.isric.org/soilgrids/latest/data/{p}/{p}_{d}_mean.vrt"

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data", "sol-france.tif")
RAW = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "scripts", ".sol_brut")

GDAL_ENV = dict(os.environ, GDAL_HTTP_MAX_RETRY="5", GDAL_HTTP_RETRY_DELAY="3",
                GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", VSI_CACHE="TRUE",
                GDAL_HTTP_MULTIPLEX="YES", CPL_VSIL_CURL_CHUNK_SIZE="1048576")


def fetch(prop, depth):
    path = os.path.join(RAW, f"{prop}_{depth}.tif")
    if os.path.exists(path):
        return path
    tmp = path + ".part"
    subprocess.run([
        "gdalwarp", "-q", "-overwrite", "-ovr", "NONE", "-t_srs", "EPSG:4326",
        "-te", *map(str, BBOX), "-tr", *map(str, RES), "-r", "near",
        "-dstnodata", "-32768", "-ot", "Int16", "-co", "COMPRESS=DEFLATE", "-co", "TILED=YES",
        "-of", "GTiff", SRC.format(p=prop, d=depth), tmp,
    ], check=True, env=GDAL_ENV)
    os.replace(tmp, path)
    print(f"  ok {prop} {depth}", flush=True)
    return path


def main():
    os.makedirs(RAW, exist_ok=True)
    jobs = [(p, d) for p in PROPS for d in DEPTHS]
    print(f"Téléchargement de {len(jobs)} couches SoilGrids…", flush=True)
    with ThreadPoolExecutor(6) as ex:
        paths = dict(zip(jobs, ex.map(lambda j: fetch(*j), jobs)))

    profile, avg = None, {}
    for p in PROPS:
        total = wsum = None
        for d, w in DEPTHS.items():
            with rasterio.open(paths[(p, d)]) as src:
                a = src.read(1).astype(np.float32)
                profile = profile or src.profile
            # Même règle que js/haie.js : 0 = pas de donnée sauf pour les cailloux
            ok = (a >= 0) if p == "cfvo" else (a > 0)
            a = np.where(ok, a, 0)
            total = a * w if total is None else total + a * w
            wsum = ok * w if wsum is None else wsum + ok * w
        with np.errstate(invalid="ignore", divide="ignore"):
            avg[p] = np.where(wsum > 0, total / wsum, np.nan)  # unités SoilGrids (×10)

    tex = avg["clay"] + avg["sand"] + avg["silt"]
    valid = np.isfinite(tex) & (tex > 0)
    bands = []
    for p in ["clay", "sand", "silt"]:
        bands.append(np.where(valid, avg[p] / np.where(valid, tex, 1) * 100, np.nan))
    bands.append(avg["phh2o"])        # pH × 10
    bands.append(avg["soc"] / 10)     # dg/kg → g/kg
    bands.append(avg["cfvo"] / 10)    # cm³/dm³ → %
    out = np.full((6,) + tex.shape, 255, np.uint8)
    for i, b in enumerate(bands):
        ok = valid & np.isfinite(b)
        out[i][ok] = np.clip(np.rint(b[ok]), 0, 254).astype(np.uint8)

    tmp = OUT + ".tmp.tif"
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    prof = dict(driver="GTiff", width=profile["width"], height=profile["height"], count=6,
                dtype="uint8", crs=profile["crs"], transform=profile["transform"], nodata=255)
    with rasterio.open(tmp, "w", **prof) as dst:
        dst.write(out)
    subprocess.run([
        "gdal_translate", "-q", "-of", "COG", "-co", "COMPRESS=DEFLATE", "-co", "PREDICTOR=NO",
        "-co", "BLOCKSIZE=128", "-co", "INTERLEAVE=PIXEL", "-co", "OVERVIEWS=NONE",
        "-co", "BIGTIFF=NO", tmp, OUT,
    ], check=True)
    os.remove(tmp)
    print(f"✅ {OUT} ({os.path.getsize(OUT) / 1048576:.1f} Mo, {valid.mean() * 100:.0f} % de pixels avec sol)")


if __name__ == "__main__":
    main()
