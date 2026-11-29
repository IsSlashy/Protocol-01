# Portefeuille à enveloppes sur devnet

Les composants de ce dossier et le client dans `packages/pool-core/envelope-runtime` proviennent du client de l’essai Styx du 29 novembre 2026, révision `3f9db78c`. Les modules communs sont importés depuis le projet existant. Le programme, le vérificateur, le prouveur WASM et les comptes locaux de l’essai sont isolés de ceux de l’ancien portefeuille.

Le portefeuille lit les montants et les frais du compte Solana `2yA5BvjDvAotYxG2MtbhNW19GwgktGyBLBztHpyCtux5` sur devnet. Les chemins `/app?wallet=phantom` et `/app?wallet=styx` ouvrent ce client. Les chemins `/app?wallet=classic` et `/app?wallet=words-classic` conservent l’accès aux soldes antérieurs sur la même origine.

Le service des enveloppes utilise le préfixe `/envelope-service/api/v2`. Les requêtes de règlement passent par OHTTP. La recharge demande une signature de transaction seulement quand le client a vérifié le profil du pool, lu le miroir et reconnu le signataire du relais de cette instance. Sans service dédié, le portefeuille peut afficher son adresse et lire le devis sur Solana. La synchronisation des notes et les transferts nécessitent le service.
