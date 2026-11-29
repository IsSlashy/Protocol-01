# Relais des enveloppes sur devnet

Le service Railway `styx-enveloppes-devnet` du projet `p01-spend-relayer` utilise une instance, le volume `/data` et la politique de redémarrage `ALWAYS`. La mise en veille est désactivée. Le signataire public du relais est `BSkRdfdNY4aoYE99szB95wMkzTDAmzChFaRU6ZMoZ4g9`.

Le bundle `worker.mjs` provient de la révision de l’essai `3f9db78c00c7be12a1e3a5f856727fc6c43812ae`. Dans un checkout de cette révision avec ses dépendances installées, `node ops/styx-v2-ticker/build.mjs` produit `ops/styx-v2-ticker/dist/ticker.mjs`. Pour reconstruire l’image, copier ce bundle sous le nom `worker.mjs` dans un répertoire de déploiement avec `Dockerfile`, `server.mjs`, `railway.json`, `package.json` et `package-lock.json` de ce dossier. Les secrets techniques sont des variables du service. Le volume conserve les liens, la file de travaux et le journal de la réserve.

Le serveur accepte les appels du projet Vercel de production avec un jeton OIDC signé, limité au domaine Railway du relais. En exploitation, vérifier le signataire via `https://styx.cash/envelope-service/api/v2/relay`, puis la demande de recharge depuis le portefeuille. `/healthz` sur Railway contrôle le processus local du conteneur. Lors d’un redéploiement avec volume, Railway peut interrompre brièvement le service.
