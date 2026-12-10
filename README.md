# Vraie Forêt — Site officiel  
**https://vraieforet.com/**

Vraie Forêt est une association loi 1901 basée en Loire-Atlantique.  
Elle accompagne les particuliers, collectivités et entreprises dans leurs projets de restauration écologique : haies bocagères, mini-forêts, mares, plessage et végétalisation.

Ce dépôt contient le code source du site officiel de l’association.  
Le site est statique, léger, sans cookies (Cloudflare Web Analytics, qui n'en dépose aucun) et hébergé via GitHub Pages.

---

## 🎯 Objectifs du site

- Présenter l’association et ses valeurs  
- Décrire les types de projets accompagnés  
- Mettre en avant les témoignages des bénéficiaires  
- Permettre un contact simple par email ou téléphone  
- Proposer une navigation claire
- Proposer un calculateur de haie bocagère (`calculateur-haie-bocagere.html`)

---

## 🧱 Stack technique

- **HTML5** (pages statiques)  
- **CSS3**  
- **Bootstrap 5** (CSS uniquement, sans JS)  
- **Cloudflare Web Analytics** — mesure d'audience sans dépôt de cookie
- **Calculateur de haie** : JavaScript sans build, Leaflet (CDN), API publiques sans clé
  (Géoplateforme IGN pour les fonds de carte, le géocodage et l'altimétrie ; SoilGrids/ISRIC pour le sol).
  Le sol de la France est précalculé dans `data/sol-france.tif` (lu par requêtes HTTP Range) ;
  les services ISRIC ne servent qu'en secours. Pour le régénérer (GDAL et uv requis) :
  `uv run --with rasterio --with numpy scripts/sol_france.py`.
  Les essences sont dans `js/haie-especes.js`, la logique dans `js/haie.js`.  
- Hébergement : **GitHub Pages**

---

## 📁 Structure du dépôt

```
.
├── css/
│   ├── bootstrap.min.css
│   └── styles2.css
├── img/
│   ├── plantation-haie-44.jpg
│   └── plantation-ripisylve-44.jpg
├── vids/
│   └── vraie-foret.mp4
├── index.html
└── README.md
```

---

## 🚀 Déploiement (GitHub Pages)

Le site est automatiquement déployé via GitHub Pages.

Pour mettre à jour le site il suffit de commit sur la branche "main".

GitHub Pages régénère ensuite le site automatiquement.

---

## ✏️ Modifier le site

### Modifier le contenu HTML  
Le contenu principal se trouve dans :  
`index.html`

### Modifier les styles  
Les ajustements de design sont dans :  
`css/styles2.css`

### Modifier les images / vidéos  
Déposer les fichiers dans `img/` ou `vids/` et mettre à jour les chemins dans l’HTML.

---

## 📬 Contact

👉 **Email** : vraie.foret@gmail.com  
👉 **Téléphone** : 06 43 67 78 14  
👉 **Site web** : https://vraieforet.com/
