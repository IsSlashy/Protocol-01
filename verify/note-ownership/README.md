# Essai de propriété d’un ancien lot

Ce modèle JavaScript décrit un **nouveau type de note** sur un registre fictif, en mémoire. L’identifiant historique du lot et sa valeur restent fixes. Chaque changement de détenteur remplace l’engagement de son secret de dépense et augmente la version du lot. Le modèle n’est relié à aucun portefeuille, serveur, programme Solana ou circuit STARK.

Depuis la racine du dépôt, lancer `node --test verify/note-ownership/model.test.mjs`.

## Trajet de 1 SOL simulé

| Action | Résultat |
| --- | --- |
| Un contributeur volontaire fournit 1 SOL de stock. | Le coffre contient 1 SOL et le lot 1 existe. Le contributeur ne conserve aucun droit de dépense sur ce lot. |
| Alice recharge 1 SOL. | Le coffre reçoit son apport, un nouveau lot de 1 SOL entre en stock et le lot 1 passe sous le contrôle du secret d’Alice. Une absence de stock de même coupure laisse son solde et son compteur de recharges intacts. |
| Alice paie Bob. | Le lot 1 garde sa valeur de 1 SOL et son identifiant. Son autorisation passe au secret de Bob. L’ordre d’Alice déjà utilisé et son secret présenté avec la nouvelle version sont refusés. |
| Bob retire. | Le compte de destination simulé reçoit 1 SOL une seule fois. Il reste 1 SOL dans le coffre, qui couvre le lot de remplacement. |

Le fonds initial est un apport explicite. Les opérations ignorent les frais pour isoler la conservation du principal. Les appels s’exécutent en séquence dans un seul processus. Le scénario « retour à Alice » vérifie qu’un ancien ordre reste caduc après deux changements de détenteur. Un détenteur peut également remettre volontairement son lot au stock.

À la recharge, le modèle tire uniformément un lot parmi tous les lots déjà en stock de la même coupure, avant de créer le nouveau lot. Le test de visibilité suit deux paiements de 1 SOL dont les retraits se font en ordre inverse. À partir des seuls événements simulés de recharge, de transfert et de retrait, le même identifiant de lot permet de retrouver le payeur de chaque retrait malgré le tirage aléatoire.

## Écart avec une mise en service

Le modèle observe les ouvertures, les versions et l’identifiant stable à chaque étape. L’opérateur de ce processus peut lire la mémoire. Les refus testés portent sur l’API du registre et supposent que son exécution est honnête. Les comptes de destination sont des identifiants de test. Ce parcours permet d’observer directement le lien entre l’apport, le lot et le retrait.

Sur Solana, il faudrait imposer les transitions dans un vérificateur et empêcher toute dépense sous une ancienne autorisation. Pour protéger le lien entre participants, le protocole devrait notamment établir l’âge, l’égalité des coupures, la conservation, le changement d’autorisation et l’unicité de la dépense sans publier de numéro de lot stable qui suivrait les détenteurs. Il faudrait également définir les engagements d’état, la finalité et la reprise après interruption. La preuve V61 déployée engage le propriétaire d’une note ordinaire dès sa création. [Relation actuelle](../../v2/vjs/src/native.rs)
