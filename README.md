# Hytale Server + Admin Panel (Docker)

Un seul conteneur : le serveur Hytale (Java 25) supervisé par un panel web Node (zéro dépendance).

## Fonctionnalités du panel (http://hôte:8080)
- Démarrer / arrêter / redémarrer / kill du serveur, statut et joueurs connectés en temps réel
- Console live (SSE) + envoi de commandes
- Mods : glisser-déposer (.jar/.zip), activer/désactiver (`mods/` ↔ `mods-disabled/`), supprimer
- Version installée vs dernière version (`hytale-downloader -print-version`), mise à jour en 1 clic, vérif auto toutes les 6 h (`AUTO_UPDATE=true` pour l'appliquer seul)
- Sauvegardes `tar.gz` (universe, mods, configs) : créer, télécharger, supprimer
- Éditeur de `config.json` (validation JSON + `.bak`)

## Démarrage
```bash
# optionnel : mettre le downloader le plus récent dans bin/ (sinon téléchargé au build)
cp ~/Downloads/hytale-downloader-linux-amd64 bin/
PANEL_PASSWORD=monmotdepasse docker compose up -d --build
```
1. Ouvre le panel, onglet **Console** : au premier lancement le downloader affiche un lien OAuth, clique dessus.
2. Une fois le serveur lancé, authentifie-le : bouton `auth login device` puis `auth persistence` (garde la session entre redémarrages).

## Variables (docker-compose / .env)
| Variable | Défaut | Rôle |
|---|---|---|
| `PANEL_PASSWORD` | `changeme` | mot de passe du panel |
| `JAVA_OPTS` | `-Xms2G -Xmx6G` | options JVM |
| `SERVER_ARGS` | | arguments en plus pour HytaleServer.jar |
| `PATCHLINE` | `release` | `release` ou `pre-release` |
| `AUTO_START` | `true` | lance le serveur au démarrage du conteneur |
| `AUTO_UPDATE` | `false` | installe seul les nouvelles versions |
| `UPDATE_CHECK_HOURS` | `6` | fréquence de vérification |

Ports : `5520/udp` (jeu, QUIC) et `8080/tcp` (panel, à mettre derrière un reverse proxy HTTPS / Dokploy). Données dans `../data`.
