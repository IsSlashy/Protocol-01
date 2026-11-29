# Essai de propriété d’un ancien lot

Ce modèle JavaScript décrit un **nouveau type de note** sur un registre fictif, en mémoire. L’identifiant historique du lot et sa valeur restent fixes. Chaque changement de détenteur remplace l’engagement de son secret de dépense et augmente la version du lot. Le modèle n’est relié à aucun portefeuille, serveur, programme Solana ou circuit STARK.

Depuis la racine du dépôt, lancer `node --test verify/note-ownership/model.test.mjs`.

Le dépôt contient aussi un circuit Rust pour l’attribution de 1 SOL. Les tests construisent une preuve STARK et vérifient une instruction Solana en lecture seule sur LiteSVM. Le registre en mémoire ci-dessous illustre séparément le parcours financier envisagé. [État du règlement et limites de l’essai](../../docs/ENVELOPPES-V1.md#attribution-dune-ancienne-note-au-shield)

Pour vérifier la preuve native et les rangs sur son transcript, lancer depuis la racine `cargo test --locked --release --manifest-path v2/Cargo.toml -p p01-vjs --features prover,stock-transfer --test stock_shield --test stock_transfer --test zk_ranks`. Pour le test du bytecode, construire le vérificateur avec `--features stock-assignment`, placer ce fichier et le programme de test `p01_v2_consumer_mock.so` dans `P01_SBF_OUT_DIR`, puis lancer `cargo test --locked --release -p p01_stark_verifier_v2 --features stock-assignment --test stock_assignment` avec `P01_SVM_GATES=devnet`.

## Trajet de 1 SOL simulé

| Action | Résultat |
| --- | --- |
| Un contributeur volontaire fournit 1 SOL de stock. | Le coffre contient 1 SOL et le lot 1 existe. Le contributeur ne conserve aucun droit de dépense sur ce lot. |
| Alice recharge 1 SOL. | Le coffre reçoit son apport, un nouveau lot de 1 SOL entre en stock et le lot 1 passe sous le contrôle du secret d’Alice. Une absence de stock de même coupure laisse son solde et son compteur de recharges intacts. |
| Alice paie Bob. | Le registre conserve le lot 1. Bob reçoit un nouveau reçu aléatoire et peut vérifier sa valeur de 1 SOL avec son propre secret. Le reçu d’Alice devient caduc. Son secret ne permet pas d’utiliser le reçu de Bob. |
| Bob retire. | Le compte de destination simulé reçoit 1 SOL une seule fois. Il reste 1 SOL dans le coffre, qui couvre le lot de remplacement. |

Le fonds initial est un apport explicite. Les opérations ignorent les frais pour isoler la conservation du principal. Les appels s’exécutent en séquence dans un seul processus. Le scénario « retour à Alice » vérifie qu’un ancien ordre reste caduc après deux changements de détenteur. Un détenteur peut également remettre volontairement son lot au stock.

Le reçu remis à chaque attribution ou transfert contient un seul champ, `handle`, tiré sur 32 octets aléatoires. L’interface `holder()` exige à la fois ce reçu et le secret du détenteur pour consulter le montant ou disposer de la note. Le numéro de lot, la version, les identités et les mouvements antérieurs ne figurent pas dans le reçu. Les essais accèdent séparément au journal privilégié du registre pour vérifier la continuité du lot. Le modèle ne simule pas le canal qui transmet le reçu au bénéficiaire.

À la recharge, le modèle tire uniformément un lot parmi tous les lots déjà en stock de la même coupure, avant de créer le nouveau lot. Le test de visibilité suit deux paiements de 1 SOL dont les retraits se font en ordre inverse. À partir des seuls événements simulés de recharge, de transfert et de retrait, le même identifiant de lot permet de retrouver le payeur de chaque retrait malgré le tirage aléatoire.

Le test précédent lit le journal privé détaillé. Un second essai expose uniquement la vue de `publicObserver()`. Chaque apport public y indique son montant et son payeur, chaque retrait indique son montant et sa destination. Un mouvement interne produit uniquement un événement avec une empreinte. Celle-ci engage par SHA-256 la transition privée, l’empreinte précédente et un sel secret aléatoire de 32 octets renouvelé pour chaque événement. L’observateur reçoit des enregistrements en lecture seule. Le registre de recherche conserve les ouvertures et vérifie leur cohérence.

L’essai permute les deux bénéficiaires en conservant les mêmes payeurs, destinations et ordre public. Les champs publics autres que les empreintes restent identiques dans les deux histoires. Aucune empreinte ne se répète et la jointure par numéro de lot ne figure plus dans cette vue. Un autre scénario donne pourtant le bon payeur à partir d’un seul apport admissible de 1 SOL avant un unique retrait de 1 SOL. Ce contrôle concerne ces événements simulés. Il n’étudie pas le trafic réseau, ne vérifie pas les dépenses en zéro connaissance et ne fournit aucune borne générale du risque de corrélation.

## Écart avec une mise en service

Le modèle observe les ouvertures, les versions et l’identifiant stable à chaque étape. L’opérateur de ce processus peut lire la mémoire. Les refus testés portent sur l’API du registre et supposent que son exécution est honnête. Les comptes de destination sont des identifiants de test. Ce parcours permet d’observer directement le lien entre l’apport, le lot et le retrait.

Sur Solana, il faudrait imposer les transitions dans un vérificateur et empêcher toute dépense sous une ancienne autorisation. Pour protéger le lien entre participants, le protocole devrait notamment établir l’âge, l’égalité des coupures, la conservation, le changement d’autorisation et l’unicité de la dépense sans publier de numéro de lot stable qui suivrait les détenteurs. Il faudrait également définir les engagements d’état, la finalité et la reprise après interruption. La preuve V61 déployée engage le propriétaire d’une note ordinaire dès sa création. [Relation actuelle](../../v2/vjs/src/native.rs)
