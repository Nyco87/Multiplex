# Étude : alléger Multiplex

*Décembre 2026. Étude seule : aucune modification du code.*

## 1. État des lieux (mesuré)

| Mesure | Valeur |
|---|---|
| Installeur `Multiplex Setup 1.0.0.exe` | **112 Mo** |
| Dossier installé (`win-unpacked`) | **370 Mo** |
| … dont `Multiplex.exe` (Chromium + Node) | 235 Mo |
| … dont `locales/` (≈ 55 langues) | 49 Mo |
| … dont `dxcompiler.dll`, `vk_swiftshader.dll`, `d3dcompiler_47.dll` | 35 Mo |
| … dont l'appli elle-même (`resources/`) | 2,8 Mo |
| Bundle JS du renderer | 2,4 Mo, **non minifié** (64 000 lignes) |
| RAM après 45 s de lecture (5 processus) | 846 Mo en working set, 544 Mo privés |
| CPU en lecture | ~0,6 cœur sur 8 |

Répartition de la RAM : renderer 378 Mo (décodage vidéo, hls.js, tampons), GPU 223 Mo, processus principal + utilitaires ≈ 245 Mo.

Ce qu'il faut en retenir :

- **Le poids sur disque, c'est Electron** : l'appli pèse 2,8 Mo sur 370.
- **La RAM et le CPU, ce sont surtout les vidéos.** Six directs décodés en parallèle coûtent à peu près la même chose dans n'importe quel moteur Chromium : Electron, WebView2 (Edge) ou Chrome. Changer de framework ne fait gagner que le « socle » (processus principal Node, runtime dupliqué), soit environ 80 à 150 Mo.

## 2. Ce qu'Electron fait pour nous (contraintes d'une migration)

Le processus principal ([src/main/index.ts](../src/main/index.ts)) est petit, mais il contourne plusieurs obstacles réseau qu'une alternative devra aussi gérer :

| Besoin | Solution actuelle | Difficulté hors Electron |
|---|---|---|
| CORS sur les manifests et segments HLS | réécriture des en-têtes `Access-Control-*` (`onHeadersReceived`) | **élevée** : c'est le point dur |
| Referer exigé par les embeds YouTube (erreurs 152/153) | injection d'en-tête | faible : sous WebView2, l'appli est servie en `http(s)://tauri.localhost`, donc le Referer existe déjà (à vérifier) |
| User-Agent sans « Electron » (CDN BFM) | réécriture du UA | nulle : WebView2 envoie un UA Edge standard |
| Résolution de l'URL signée Dailymotion | `net.fetch` via la pile Chromium | moyenne : le CDN rejette les clients non-navigateur, un client Rust risque d'être refusé |
| Lecture auto muette, pas de ralentissement en arrière-plan | `autoplayPolicy`, `backgroundThrottling: false` | faible : arguments WebView2 / option de fenêtre |
| Barre de titre avec boutons Windows natifs | `titleBarOverlay` | moyenne : à redessiner en HTML, le menu Snap Layouts de Windows 11 est perdu (ou plugin tiers) |
| Plein écran, thème, liens externes | IPC simples | nulle |

## 3. Pistes

### Piste A : optimiser Electron sur place (recommandée en premier)

Effort : une demi-journée. Risque : très faible.

1. **Ne garder que les locales utiles.** `electronLanguages: [fr, en-US]` dans `electron-builder.yml`. Gain : environ 48 Mo installés et 15 à 20 Mo sur l'installeur.
2. **Minifier le renderer.** electron-vite ne minifie pas par défaut : `build.minify: true` côté renderer. 2,4 Mo deviennent environ 0,7 Mo, d'où un démarrage un peu plus rapide.
3. **Compression maximale de l'installeur.** `compression: maximum` dans `electron-builder.yml`. Gain de quelques Mo, au prix d'un build plus long.
4. **Remplacer `framer-motion` par des transitions CSS** si l'usage reste simple (fondus, glissements de panneaux). Gain : environ 100 Ko de JS et un peu de CPU pendant les animations.
5. **Réduire le coût des vidéos** (c'est le levier qui compte pour la RAM et le CPU) :
   - plafonner la qualité des miniatures avec hls.js (`capLevelToPlayerSize: true`, voire `autoLevelCapping` bas pour les flux non agrandis), pour ne pas décoder du 1080p dans une tuile de 400 px ;
   - réduire la mémoire tampon des flux muets (`maxBufferLength` / `backBufferLength` à quelques secondes) ;
   - pour YouTube, demander une qualité basse aux miniatures (`setPlaybackQuality` est souvent ignoré, mais la taille de l'iframe joue).
   Gain attendu : plusieurs centaines de Mo de RAM et une forte baisse du CPU et du GPU avec 6 flux. C'est bien plus que ce qu'apporterait un changement de framework.
6. Retirer `vk_swiftshader.dll`/`dxcompiler.dll` : **non recommandé**. Ces DLL servent de repli au rendu GPU, et les retirer casserait l'appli sur certains PC.

Résultat estimé : un installeur d'environ 90 Mo, environ 320 Mo installés, et une RAM nettement plus basse grâce au point 5.

### Piste B : migrer vers Tauri 2 (WebView2)

Effort : 3 à 5 jours. Risque : moyen.

- **Gains** : un installeur d'environ 5 à 10 Mo (WebView2 est déjà présent sur Windows 10/11), 15 à 20 Mo installés, environ 100 Mo de RAM en moins (pas de processus Node, runtime partagé avec Edge). WebView2 reçoit les mises à jour de sécurité de Windows Update, alors qu'Electron demande une nouvelle release à chaque fois.
- **Le renderer React ne change presque pas** : seul `window.multiplex` est remplacé par des commandes Tauri (`invoke`), dans 3 fichiers.
- **Points durs** :
  - *CORS HLS* : trois options.
    - (a) Lancer WebView2 avec `--disable-web-security`. C'est simple, mais la sécurité baisse pour toute la page, iframes YouTube comprises.
    - (b) Un protocole maison `stream://` servi en Rust (proxy asynchrone avec `reqwest`), branché via un `loader` hls.js. C'est propre, mais chaque segment passe par Rust, avec un coût CPU modeste.
    - (c) Intercepter `WebResourceRequested` de WebView2 via `with_webview` + `webview2-com`. C'est l'équivalent exact d'aujourd'hui, mais aussi le plus complexe.
  - *Dailymotion* : à tester tôt. Si le CDN refuse le client Rust, il faudra faire la résolution dans la WebView.
  - *Barre de titre* : à refaire en HTML (boutons réduire, agrandir, fermer).
  - Il faut ajouter Rust à la chaîne de build et adapter le workflow GitHub Actions.
- **Le décodage vidéo ne gagne rien** : WebView2, c'est Chromium.

### Piste C : autres frameworks à WebView (Wails/Go, Neutralino, Electrobun)

Les gains sont du même ordre que Tauri. Wails offre un middleware HTTP Go pratique pour proxifier le HLS, mais son écosystème est plus petit. Neutralino n'a pas de hook réseau, donc pas de solution au CORS. Electrobun ne cible pas encore Windows de façon mature. **Aucun avantage décisif sur Tauri.**

### Piste D : application web ou PWA, sans installation

Impossible sans serveur : le CORS HLS, le Referer YouTube et la résolution Dailymotion exigent un proxy hébergé, avec un coût et des enjeux de droits de diffusion. **Écartée.**

## 4. Recommandation

1. **Faire la piste A tout de suite**, en particulier le point 5 (qualité et tampons des miniatures). C'est le seul levier qui réduit vraiment la RAM et le CPU ressentis, et il resservira tel quel en cas de migration.
2. **Remesurer** dans les mêmes conditions (même disposition, 6 flux, 45 s) pour chiffrer le gain.
3. **Envisager Tauri seulement si la taille de l'installeur ou la fréquence des mises à jour gênent vraiment.** Dans ce cas, commencer par un prototype d'une journée qui valide les deux risques : le CORS HLS (option b) et la résolution Dailymotion. Si l'un échoue, rester sur Electron.

## 5. Résultats de la piste A (mesurés)

Appliqué : 11 langues Chromium, flux de grille plafonnés à 720p, tampons hls.js de 20 s en avant et 5 s en arrière.

Protocole : build de référence (commit `73b5927`) contre build modifié. Les deux tournent sur le même Electron, avec la même disposition (grille 2×2 : franceinfo, BFMTV, France 24, TV5Monde Info) et le même écran (1920×1080 à 125 %). Chaque mesure est prise après 60 s de lecture, le CPU étant mesuré sur les 20 s suivantes. J'ai fait 2 ou 3 passages par version, en alternance.

| Mesure | Avant | Après |
|---|---|---|
| Taille installée (`win-unpacked`) | 370 Mo | 329 Mo |
| RAM privée (moyenne) | 500 Mo | 471 Mo (−6 %) |
| RAM, working set (moyenne) | 814 Mo | 793 Mo |
| CPU | 0,75 cœur | 0,46 à 0,76 cœur (pas de différence au-delà du bruit) |
| Vidéo déjà lue gardée par flux | 31 à 34 s | 5 à 15 s |
| Vidéo en avance par flux | 7 à 29 s | 6 à 29 s |

Constats :

- **Tampons.** Le tampon arrière ne descend pas sous la durée d'un segment : hls.js retient au moins `max(5 s, durée cible)` et ne supprime que des segments entiers. Le tampon avant dépasse 20 s sur France 24 pour la même raison, et ailleurs il est surtout limité par la distance au direct. Le gain d'environ 30 Mo correspond à 4 × ~25 s de vidéo compressée.
- **Plafond 720p.** Il est sans effet sur cet écran. Une tuile de grille y fait 775 px de large, et `capLevelToPlayerSize` choisissait déjà 480 à 576p. Il servira sur un écran 1440p ou 4K.
- **Vérification du plafond.** Je l'ai contrôlé avec un build de test plafonné à 360p. La grille passe en 360p et 288p. Le flux agrandi remonte en 1080p en moins de 30 s, et les miniatures descendent à 216p.
- **France 24** n'a qu'une seule qualité (1080p) : aucun plafond ne peut s'y appliquer.
- **Ce qui pèse vraiment.** La RAM restante vient du décodage, du GPU et du socle Chromium. Pour aller plus loin, il faudrait plafonner davantage les miniatures (360p par exemple). Le build de test à 360p mesurait 444 Mo de RAM privée, sur un seul passage.
