# Notifications de L’instant

Petit serveur gratuit (Cloudflare Workers) qui envoie les notifications de L’instant quand l’app est fermée.

- L’app chiffre chaque notification avant de l’envoyer. Le serveur connaît l’heure d’envoi, jamais le texte.
- Rien à configurer : la clé d’envoi est créée toute seule au premier usage.
- Une fois installé, copie son adresse (`https://….workers.dev`) dans L’instant, Réglages, Rappels.
