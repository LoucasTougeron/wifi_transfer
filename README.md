# Wi-Fi Transfer

Envoyer photos, fichiers, liens et textes entre le PC et le téléphone, sur le Wi-Fi de la maison, sans câble.

## Lancer

Double-clic sur **Lancer.bat** (ou `python server.py`). La page s'ouvre sur le PC avec un QR code.

1. Le téléphone (même Wi-Fi) scanne le QR code ou ouvre `http://<ip-du-pc>:8765`.
2. Il envoie une **demande d'accès** et affiche un code à 4 chiffres.
3. Sur le PC, vérifier que c'est le même code puis cliquer sur **Accepter**.

Le téléphone reste autorisé (cookie) jusqu'à ce que le PC lui retire l'accès.

Les fichiers choisis restent en attente (avec un aperçu, et on peut en retirer) jusqu'au clic sur **Envoyer**.

Les fichiers reçus arrivent dans le dossier **Téléchargements** de Windows. Pour en choisir un autre, utiliser le bouton « Changer… » sur la page du PC (le choix est gardé dans `config.json`).

## Qualité des photos

Les fichiers sont transférés tels quels, octet par octet : pas de compression ni de redimensionnement, et la date d'origine est gardée.
Seule exception : sur **iPhone**, Safari peut convertir les photos HEIC en JPEG au moment de la sélection.
Pour garder l'original exact, choisir **« Choisir un fichier »** (app Fichiers) plutôt que « Photothèque ».

## Premier lancement sous Windows

Le pare-feu demande l'autorisation pour Python : cocher **Réseaux privés**.
Le Wi-Fi doit être réglé en réseau **privé** (Paramètres > Réseau > Wi-Fi > Propriétés).

## Options

| Variable / argument | Effet |
|---|---|
| `WT_PORT=8766` | changer de port |
| `WT_DIR=D:\Photos\Import` | imposer le dossier de réception (le bouton « Changer… » est alors masqué) |
| `--no-browser` | ne pas ouvrir le navigateur au démarrage |

## Sécurité

- Seul le PC lui-même (localhost) peut accepter, refuser ou retirer des appareils.
- Un appareil qui n'est pas validé ne peut rien voir, rien envoyer et rien télécharger.
- Max. 5 demandes en attente ; une demande expire au bout de 10 min.
- Protections contre CSRF et DNS rebinding, noms de fichiers nettoyés, aucun fichier exécuté ni affiché en HTML.
- La connexion est en HTTP simple (non chiffrée) : à utiliser sur un réseau de confiance, pas sur un Wi-Fi public.
