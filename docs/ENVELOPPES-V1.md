# Enveloppes Styx sur Solana

## Pointage du 29 novembre 2026

Sur le devnet isolé, une recharge a effectivement financé un paiement direct de **1 SOL net** à un autre portefeuille Styx. Le retrait public du destinataire reste bloqué dans les conditions observées. L’attribution d’une ancienne note au moment de la recharge attend encore son règlement atomique. **Le mainnet reste fermé.** [Reçus et vérifications](#paiement-directement-au-destinataire) · [État des programmes et conditions d’ouverture](PREPARATION-MAINNET-ENVELOPPES.md) · [Budget de lancement](BUDGET-ENVELOPPES-MAINNET.md)

### Du dépôt au solde disponible

| Étape de l’essai devnet instrumenté, avant les optimisations | Durée observée |
| --- | ---: |
| Horodatage du bloc du dépôt → note de recharge disponible dans le portefeuille technique | environ 2 min 10 s |
| Déclenchement de l’envoi par le portefeuille → règlement détecté | 7,20 s |
| Règlement détecté → 1 SOL visible et disponible chez le destinataire | 2 min 48,30 s |
| Déclenchement de l’envoi → disponibilité chez le destinataire | **2 min 55,50 s** |

L’essai concerne un paiement direct V61, aux slots **527446576** et **527447160**. L’horodatage du bloc est à la seconde. Les trois autres durées utilisent l’horloge du banc d’essai. L’attente dépend de la position du paiement dans la fenêtre de 750 slots et de la finalisation. Ce parcours ne comporte pas de retrait public confirmé. [Dépôt](https://explorer.solana.com/tx/5X5tvh8vk15aqcw2Ce7cFB9jEebsfACBwgWXDvYdY2xj8pMW7mxhyecbhCTeXKe4EwErjRV7cLUMLbLMTWUTC3rr?cluster=devnet) · [Paiement](https://explorer.solana.com/tx/48RacVMSwwHnDPHAQwKV4muTjfw7qjFjiANKj1zPUBt5TQrh2SNZTDUjJqjGQpmMynUG617BpYz8bcsjQPAmftaG?cluster=devnet)

### Travail économisé par synchronisation

Sur le SDK optimisé, une copie en mémoire du portefeuille technique sans la note enregistrée a retrouvé et déchiffré la sortie du règlement historique. Au slot de contrôle 527472546, la première synchronisation a pris **495,2 ms** jusqu’à l’affichage du solde de **1 SOL**, après **89,7 ms** d’ouverture. Elle a effectué 16 lectures du miroir local (2 895 175 octets) et 3 lectures RPC. Les trois synchronisations suivantes ont pris **350,3 ms en médiane**, avec 1 lecture du miroir et 3 lectures RPC chacune. Le serveur disposait déjà des fenêtres finalisées.

L’enveloppe reçue contient 1 SOL net et sa réserve de frais est nulle. Le projet de retrait de 0,5 SOL reste en attente avec **1 groupe admissible sur les 20 requis**. Le payeur technique avait 0,001344167 SOL disponibles pour une nouvelle recharge facturée 1,010655833 SOL. Le faucet RPC officiel a renvoyé le code 410. Il n’y a donc pas de nouvelle mesure complète après optimisation.

| Mesure médiane sur les mêmes données devnet finalisées | Avant | Après |
| --- | ---: | ---: |
| Lire la configuration, la ligne du point de contrôle et l’accumulateur via le proxy de l’application, 10 paires alternées | 276,06 ms · 3 appels | 88,57 ms · 1 appel |
| Reconstituer localement la racine et un chemin de Merkle, 9 feuilles au slot 527472546 | 0,850 ms | 0,004 ms |
| Construire les deux fenêtres du dépôt et du paiement, à partir d’un miroir local vide | 3,942 s | 3,163 s |

Les lectures groupées proviennent du même état finalisé. Les racines, les chemins testés et les octets des fenêtres correspondent aux anciennes lectures. Pour le miroir, quatre lectures au maximum se partagent la capacité disponible. Les deux versions ont fait 44 appels RPC et lu 134 935 octets. La comparaison directe avec le fichier historique utilise deux mesures par version en ordre alterné. L’état du cache d’Helius est inconnu. Le portefeuille conserve les contrôles de preuve, de finalité et de retrait. Ces mesures isolent des étapes différentes, dont certaines peuvent déjà être en cache au moment du paiement. Un gain de bout en bout demande une nouvelle série d’envois couvrant différentes positions dans la fenêtre. [Banc de synchronisation](../scripts/bench/ops/envelope-sync.mts) · [Banc du miroir](../scripts/bench/ops/mirror-read.mts) · [Tests des chemins de Merkle](../packages/pool-core/test/checkpointView.test.ts)

Pour reproduire la lecture depuis le checkout configuré pour l’instance locale, utiliser `node --import tsx scripts/bench/ops/envelope-sync.mts --rpc http://127.0.0.1:4391/api/v2/read --mirror http://127.0.0.1:4392`. Le banc vérifie le réseau, le propriétaire du compte et l’égalité des résultats avant d’afficher une mesure.

La suite générale de `packages/pool-core` a passé **1 143 tests dans 125 fichiers**, en série. Les **7 essais ciblés LiteSVM** sur les binaires de l’instance et les **8 tests du calculateur de lancement** ont également réussi. Le site de production a compilé avec Node 24 dans une installation indépendante puis servi `/app` en HTTP 200. [Qualification des binaires et du site](PREPARATION-MAINNET-ENVELOPPES.md#binaires-de-qualification) · [Tests du budget](../scripts/bench/ops/launch-budget.test.mjs)

## Ce qui fonctionne en local

Dans l’onglet Envoyer, chaque choix correspond à une note disponible du portefeuille. Deux notes de 1 SOL donnent deux choix. Le SDK conserve la note choisie lors de la préparation et la réserve dès sa remise au relais. Un envoi direct livre la valeur faciale entière. Si la note reçue contient uniquement sa valeur faciale, un nouvel envoi exige des frais disponibles séparément. Les essais vérifient que le principal d’une autre enveloppe utilisée pour sa provision reste au portefeuille. [Sélection et réenvoi d’une note](../packages/pool-core/test/selectedEnvelope.test.ts)

Pour les enveloppes fixes, deux recharges du même Phantom peuvent se suivre dès la transmission de la première. Chaque recharge a sa signature et son propre état de confirmation. Les dépôts depuis cette même adresse sont publiquement reconnaissables sur Solana. [Essai de deux dépôts successifs](../packages/pool-core/test/depositNotSent.test.ts)

Le portefeuille envoie une enveloppe pour un montant net de 1, 2, 3, 4 ou 5 SOL, puis de 5 en 5 jusqu’à 100 SOL. Tous les montants utilisent le même pool. Avec l’adresse de réception Styx du destinataire, le paiement lui appartient dès le règlement. Il peut ouvrir son portefeuille pour découvrir la note chiffrée. L’expéditeur peut lui partager le même lien de réception générique que pour tout autre paiement. Avec une ancienne adresse d’enveloppe `p01pq:`, le portefeuille propose le lien chiffré à réclamer.

Le parcours reprend la forme de la V1. La dépense se règle avec le vérificateur STARK V61 du travail T7. L’ancien vérificateur de retrait V1 a un défaut documenté de double dépense. L’instruction de dépôt historique conserve un test de compatibilité distinct.

| Opération | Ce que l’essai vérifie |
| --- | --- |
| Alimenter le pool | Le profil à neuf montants accepte 1, 2, 3, 4, 5, 10, 20, 50 ou 100 SOL. Pour 1 SOL choisi avec le tarif de 1 %, le portefeuille public paie 1,010650469 SOL plus le réseau. Une note contient 1 SOL de valeur d’enveloppe et 0,00065 SOL pour le premier envoi direct. Les dépôts du profil antérieur gardent leur valeur créditée. |
| Envoyer | En paiement direct, le test constate un débit de 3,00065 SOL pour 3 SOL crédités. Avec un lien à réclamer pour le même montant, les deux opérations ont chacune des frais de 0,00065 SOL, soit au minimum 3,00130 SOL de solde privé disponible. Ce calcul porte sur les frais du protocole entre soldes privés. |
| Recevoir | Le lien partagé contient le paiement chiffré pour l’adresse hybride du destinataire. Trois enveloppes créditent successivement 1, 3 et 100 SOL au même destinataire. Son solde privé atteint 104 SOL. L’expéditeur connaît le secret de l’enveloppe qu’il a créée. |
| Retirer | Un portefeuille dont la note provient d’une recharge admissible retire exactement 100 SOL vers une adresse neuve. Le destinataire des enveloppes détient ensuite 107 SOL privés. Son retrait de 100 SOL, identique au montant d’une enveloppe reçue, est bloqué. Dans le test, ses 107 SOL restent dans Styx. |
| Remplir un arbre | Le moteur utilise des arbres de 4 194 304 positions et passe à l’arbre suivant une fois que celui-ci est ouvert et financé. Une transaction peut consommer plusieurs positions. |

## Financer les premiers envois sur le mainnet

L’objectif est de servir la première enveloppe puis les suivantes avec zéro débit du portefeuille personnel du fondateur. Sur une ère ayant activé la réserve commune, une recharge de 1 SOL affecte 1 SOL à l’enveloppe, 0,00065 SOL au premier envoi direct et, au tarif de 1 %, 0,01 SOL à la réserve commune. La valeur de l’enveloppe et sa réserve privée restent dues au client jusqu’à leur dépense.

Le relais avance les frais réseau et le solde minimum des comptes temporaires de vérification. Il récupère les fonds libérés à la clôture. Avec une part de trésorerie nulle sur l’envoi privé, un règlement réussi lui verse 649 062 lamports. Les 938 autres lamports des frais d’envoi alimentent le traitement du pool. Le relais peut alimenter le compte de maintenance sous plafond. [Règlement du programme](../programs/zk_shielded/src/value_pool/ix.rs) · [Budget du relais](../packages/pool-core/src/relayer/service.ts) · [Alimentation de la maintenance](../packages/pool-core/src/server/crank.ts)

L’autorité de l’ère active une réserve distincte du coffre privé et fixe son relais destinataire et sa cible. Une recharge à frais positifs verse la commission à cette réserve dans la transaction du dépôt. Si le relais passe sous 80 % de la cible, le service peut transférer le surplus disponible de la réserve, dans la limite de la cible et en laissant le minimum de loyer du compte intact. La vérification a lieu toutes les cinq minutes par défaut. Le relais paie la transaction et consigne le débit, le crédit net et les frais après finalisation. Un tiers peut également payer les frais réseau du premier réapprovisionnement si le relais a zéro SOL. La clé destinataire et la cible sont fixées pour l’ère. [Réserve du programme](../programs/zk_shielded/src/value_pool/fee_reserve.rs) · [Service de réapprovisionnement](../packages/pool-core/src/server/feeReserve.ts)

Avec le tampon de preuve et le compte de préparation du relais déjà financés, le SDK V61 prévoit 0,046680160 SOL disponibles pour un paiement simultané. Le budget de lancement porte cette avance à 0,046690160 SOL pour couvrir les frais observés, avant la réserve de sécurité. Le premier paiement d’un nouvel opérateur doit aussi financer son compte de préparation de 4 096 octets. Les 0,01 SOL de recette d’une première recharge de 1 SOL ne couvrent donc pas à eux seuls l’avance du relais. Une dotation de lancement appartenant au protocole ou les fonds d’un opérateur indépendant peuvent couvrir le démarrage. Le déploiement des programmes et l’ouverture du pool ont leur propre budget.

L’adresse de trésorerie compilée dans ce binaire est celle du devnet. Avant un déploiement mainnet, la destination des recettes, son contrôle et le financement de démarrage doivent être établis pour le réseau de production. [Autorité de trésorerie](../programs/zk_shielded/src/fee.rs)

Le feu vert mainnet demande deux vérifications distinctes.

1. Avant l’ouverture des dépôts, vérifier la provenance des fonds et les soldes disponibles du déployeur, du relais et du compte de maintenance. Exécuter une recharge, un premier envoi et un retrait avec des fonds de test, vérifier le montant net reçu et constater zéro lamport débité au fondateur. Les frais d’exploitation transitent par des comptes communs à l’activité du protocole pour éviter un virement public du payeur vers le relais à chaque envoi.
2. Sur une période qui comprend des échecs et des jours sans trafic, comparer les frais réellement encaissés avec les dépenses réseau, la maintenance, le RPC et l’hébergement. Le seuil de rentabilité dépend de ces mesures et du volume. Un test sur devnet ne suffit pas à l’établir.

Le portefeuille permet d’envoyer une enveloppe vers une adresse Styx dès que la note est disponible et que le point de contrôle est confirmé. Si trop peu de dépôts indépendants sont compatibles avec le paiement, il affiche un avertissement. Le montant et l’heure peuvent permettre de rapprocher l’envoi du dépôt. Les contrôles du retrait public restent obligatoires et peuvent suspendre le retrait tant que le pool est peu actif. [Règles du garde](../packages/pool-core/src/guard.ts) · [Décision du portefeuille](../packages/pool-core/src/wallet/core.ts)

Pour un retrait public, le relais officiel exige au moins 20 groupes de déposants admissibles au point de contrôle utilisé par la preuve. Un transfert interne dont la preuve fixe la sortie publique à zéro peut passer avec un seul déposant. Le relais utilise la signature des dépôts publics, leur premier financeur identifié et les limites de l’arbre. Une fenêtre historique sans attribution vérifiable ne contribue pas au seuil. Vingt groupes observés peuvent appartenir à moins de vingt personnes. Seul le portefeuille dispose de l’historique privé nécessaire pour vérifier, par exemple, si un retrait public correspond exactement à une enveloppe reçue. [Admission du relais](../packages/pool-core/src/relayer/envelopeCrowd.ts)

Le [calculateur de lancement](../scripts/bench/ops/launch-budget.mts) prend les soldes en lamports. Le mode `--profile envelopes-v61 --check` signale les déficits par compte et renvoie une erreur tant qu’un payeur n’a pas reçu les fonds prévus. Les entrées `--launch-funds`, `--relayer-funds` et `--crank-funds` représentent trois soldes distincts. `--reserve-funds` représente les fonds d’exploitation encore disponibles en trésorerie. Renseigner aussi la provision de frais avec `--deployment-fees` et les seuils réellement configurés sur le relais. Le calcul utilise les montants saisis et ne signe aucune transaction.

Le 29 novembre 2026, le RPC public de Solana mainnet a indiqué 21 457 920 lamports pour le compte de préparation de 4 096 octets et 1 183 761 920 lamports pour le tampon de preuve de 232 896 octets. Ces soldes minimums dépendent des paramètres réseau en vigueur. [Méthode de vérification Solana](https://solana.com/docs/rpc/http/getminimumbalanceforrentexemption)

## Refaire la vérification

Dans `packages/pool-core`, la première commande vérifie toutes les valeurs nettes sans lancer la chaîne simulée.

```sh
pnpm exec vitest run test/fixedEnvelope.test.ts --maxWorkers=1
```

Pour le règlement, renseigner `P01_LITESVM_BRIDGE` avec le chemin du bridge LiteSVM, `P01_ZK_SO` avec le programme zk_shielded compilé **depuis cette branche**, `P01_VERIFIER_V2_SO` avec le vérificateur STARK V61 et `P01_CPI_CALLER_SO` avec le programme de test du précompilé. La procédure de construction du dépôt figure dans [sbf-litesvm.sh](../scripts/ci/sbf-litesvm.sh). Depuis le même répertoire, lancer

```sh
pnpm exec vitest run -c vitest.litesvm.config.ts test/litesvm/fixedEnvelopes.test.ts test/litesvm/envelopeConfig.test.ts --maxWorkers=1
```

Le premier test crée des portefeuilles et une chaîne locale à usage unique. Il utilise le prouveur WASM et les programmes Solana compilés. Il contrôle les soldes, avec 25 autres déposants synthétiques et une horloge accélérée. Le banc vérifie les signatures des réclamations côté hôte. Le second test vérifie les règles de modification du pool. Ces durées locales ne mesurent ni l’attente de Phantom ni celle du réseau.

Dans une application de développement reliée à cette ère, `NEXT_PUBLIC_STYX_V2=1` sélectionne le portefeuille de règlement et `NEXT_PUBLIC_STYX_FIXED_ENVELOPES=1` active le parcours d’envoi local. L’interface vérifie le profil annoncé par le pool. Les variables seules ne créent ni pool ni réseau. [Profil de l’ère](../packages/pool-core/src/fixedEnvelope.ts) · [Test du paiement et du retrait](../packages/pool-core/test/litesvm/fixedEnvelopes.test.ts)

## Conditions pour la promesse de confidentialité

1. **Autorisation de dépense.** Le règlement utilise une preuve STARK. La réclamation du lien demande aussi une signature Ed25519 dans le protocole Styx. Une version qui garantit l’autorisation post-quantique dans le pool doit établir cette propriété pour le chemin de dépense et pour l’origine des clés, même si les signatures du L1 restent classiques. [Réclamation du wallet](../packages/pool-core/src/wallet/core.ts)
2. **Confidentialité des données archivées.** L’enveloppe utilise le mécanisme hybride ML-KEM-768 et X25519. La spécification du STARK délimite sa démonstration de confidentialité au modèle classique et laisse sa généralisation quantique ouverte. Un test de paiement réussi ne tranche pas cette question. [Chiffrement du lien](../apps/web/lib/pay-v2/recipientClaim.ts) · [Spécification, §12.5](../v2/compact-v2/SPEC.md)
3. **Corrélation du dépôt au retrait.** Les adresses publiques, les montants et les heures d’entrée et de sortie restent observables. Des adresses distinctes peuvent appartenir au même acteur. Une mesure indépendante en trafic réel doit rendre compte du taux de rapprochements corrects, du délai et du taux de paiements servis. L’essai devnet avait les paramètres de borne `K`, `D_dep` et `D_exit` à zéro. Le garde du portefeuille utilise davantage d’informations que le programme Solana. Une règle du client ne constitue pas une preuve d’impossibilité de corrélation pour tous les observateurs ou tous les clients du protocole. [Bornes vérifiées par le programme](../programs/zk_shielded/src/value_pool/ix.rs)
4. **Portée des coupures.** Le wallet officiel vérifie le montant demandé pour un lien. La preuve actuelle autorise des valeurs privées dans un intervalle. Imposer les 24 coupures à tout client indépendant exige une contrainte vérifiée par le programme pour les notes d’enveloppes.
5. **Parcours utilisateur.** La simulation établit le règlement de fonds de test. Avant un usage public, il reste à vérifier le parcours avec deux véritables sessions Phantom, mesurer les délais, et faire examiner indépendamment les hypothèses de sécurité de la version retenue.

La promesse doit préciser qui observe quoi. Un tiers qui lit Solana voit les recharges et les retraits publics. Une personne qui reçoit le lien connaît les informations que l’expéditeur lui a communiquées. Un opérateur qui voit le trafic réseau peut disposer d’horodatages supplémentaires. Le portefeuille s’appuie sur son miroir pour l’attribution des dépôts publics aux financeurs. La racine de Merkle engage les notes, sans authentifier à elle seule cette attribution. Le seuil du relais et les vérifications locales ne donnent pas une borne chiffrée du risque de rapprochement pour ces observateurs.

## Paiement directement au destinataire

Le formulaire reconnaît l’adresse de réception Styx et son lien de paiement. Il crée une note ordinaire pour son propriétaire. Le lien de notification `/app#received` ouvre l’onglet de réception et ne contient ni adresse, ni montant, ni secret. Le destinataire peut synchroniser son portefeuille même s’il ne reçoit jamais la notification. L’expéditeur ne peut pas reprendre ce paiement après un délai. Le parcours sur demande a également réglé 0,37 SOL dans un pool avec les liens au porteur désactivés. [Test de paiement sur demande](../packages/pool-core/test/litesvm/real.test.ts)

Dans le paiement direct V61 vers une adresse Styx, le message ouvert par le destinataire contient une version, le montant, l’index de **sa** clé de réception, deux valeurs aléatoires propres à la nouvelle note et 51 octets réservés à zéro. Le portefeuille recalcule l’engagement de cette sortie, le compare à celui publié par le pool et le conserve. Le destinataire peut donc reconnaître la transaction dans laquelle il a été payé. Le marqueur de dépense public (*nullifier*) enregistré avec la sortie se calcule à partir de secrets de la note dépensée. Le format du message ne prévoit aucun champ pour l’engagement d’entrée, le portefeuille Phantom du payeur ou sa signature de dépôt. [Construction du message](../packages/pool-core/src/staticAddr.ts) · [Vérification par le destinataire](../packages/pool-core/src/wallet/scan.ts) · [Calcul du marqueur](../v2/vjs/src/native.rs)

Dans l’essai local de 1 SOL, le destinataire déchiffre les 192 octets du message et retrouve sa note dans la première sortie du règlement. Le test recherche les adresses du financeur et du payeur, la signature du dépôt, `x` et l’engagement de la feuille déposée. Il vérifie leur présence dans les opérations d’entrée puis leur absence sous forme littérale dans les transactions de préparation et de paiement, les données transmises au relais, la note du destinataire, le règlement du retrait et le virement public suivant. Cette vérification porte sur les valeurs observables et leurs encodages usuels. [Test avec les programmes Solana dans LiteSVM](../packages/pool-core/test/litesvm/envelopeExitVisibility.test.ts)

Sur l’essai devnet de 1 SOL, la signature, l’adresse payeuse, la valeur `x` et l’engagement de la feuille figurent tous dans le dépôt au slot 527446576. Aucune de ces quatre valeurs n’apparaît telle quelle dans les comptes, signatures, instructions ou journaux du règlement au slot 527447160. Les deux engagements de sortie diffèrent de la feuille d’entrée. Le garde avait observé un seul groupe de déposants admissible au moment de cet essai. La chronologie permettait donc de soupçonner un payeur malgré l’absence de référence directe. [Dépôt devnet](https://explorer.solana.com/tx/5X5tvh8vk15aqcw2Ce7cFB9jEebsfACBwgWXDvYdY2xj8pMW7mxhyecbhCTeXKe4EwErjRV7cLUMLbLMTWUTC3rr?cluster=devnet) · [Paiement devnet](https://explorer.solana.com/tx/48RacVMSwwHnDPHAQwKV4muTjfw7qjFjiANKj1zPUBt5TQrh2SNZTDUjJqjGQpmMynUG617BpYz8bcsjQPAmftaG?cluster=devnet)

## Attribution d’une ancienne note au shield

Le circuit expérimental `0x5354` traite une coupure de 1 SOL. Le détenteur d’un ancien lot autorise son attribution à une nouvelle clé. La preuve vérifie l’appartenance à la racine fournie, conserve le numéro de lot privé et le montant et engage le nouveau propriétaire. Le test lie la preuve au payeur, au montant et aux sorties indiqués dans l’intention de recharge. L’instruction de vérification en lecture seule passe sur le bytecode Solana dans LiteSVM. Après 16 fragments, elle consomme 1 216 241 unités de calcul sur les 1 399 850 disponibles dans cet essai. Le contrôle de masquage sur le transcript échantillonné donne un rang de 252 sur 252. [Circuit](../v2/vjs/src/stock_transfer.rs) · [Exécution Solana simulée](../programs/p01_stark_verifier_v2/tests/stock_assignment.rs) · [Mesure de rang](../v2/vjs/tests/zk_ranks.rs)

Le programme du pool devnet règle toujours les notes ordinaires du circuit 8. Un règlement du nouveau type doit authentifier l’ancien stock financé, encaisser la recharge, vérifier le remplacement du lot et consommer son droit de dépense dans la même opération. Le portefeuille doit ensuite livrer, dépenser et retirer ce nouveau type de note. Le choix du lot et les métadonnées de transport comptent également pour la confidentialité vis-à-vis du relais. La vérification d’appartenance seule ne cache pas au fournisseur le lot qu’il a choisi. Au pointage du slot devnet 527460651, aucun stock volontaire utilisable n’a été identifié et le garde comptait 0 groupe admissible sur les 20 requis.

Le comportement souhaité est de placer la nouvelle recharge en stock et d’attribuer au déposant un lot de même valeur déjà présent. Le [modèle de référence](../verify/note-ownership/README.md) exerce ce parcours de 1 SOL en mémoire. Le lot conserve son identité pendant que son droit de dépense change. Les notes ordinaires du programme V61 en service engagent leur propriétaire dès leur création. L’émetteur historique de notes de trésorerie conserve pour sa part les moyens de dépenser les notes distribuées. Ces deux versions doivent être distinguées lors d’une mesure. [Propriété V61](../v2/vjs/src/native.rs) · [Émission historique](../apps/web/app/api/issue-note/route.ts)

Dans le modèle, le bénéficiaire reçoit une référence aléatoire de 32 octets qui change à chaque remise. Son secret lui permet de vérifier le montant et de dépenser le lot. Le registre interne peut toujours retracer le lot. Pour mettre ce type de note en service, la preuve STARK et le règlement doivent faire respecter ensemble le dépôt, l’attribution, la révocation de l’ancienne autorisation et la conservation de la valeur, tout en cachant cette correspondance. Une conversion de notes ordinaires existantes doit être autorisée par leurs détenteurs et rendre leur ancienne voie de dépense inutilisable.

Un retrait paie une adresse Solana publique. Si cette adresse envoie ensuite les SOL vers une autre adresse dans Phantom, la seconde transaction révèle directement le lien entre ces deux adresses. Remonter de là au déposant d’entrée est une question distincte. La relecture des captures de l’ancienne V1 a trouvé une occurrence du portefeuille recherché sur le cas `v4-wired` et zéro sur les données couvertes par `v4-relayed`, où il n’y avait encore aucun transfert ultérieur. [Conditions des deux captures](../verify/fixtures/v4-relayed/README.md)

Le [test du retrait et du transfert public suivant](../packages/pool-core/test/litesvm/envelopeExitVisibility.test.ts) utilise le programme ordinaire actuel sur LiteSVM. Il règle 1 SOL entre deux portefeuilles Styx, attend que les conditions de confidentialité soient réunies, retire 0,5 SOL et transfère ensuite 0,49 SOL vers une seconde adresse publique. Les deux dernières adresses figurent dans le même transfert public. Les 61 dépôts identiques de ce scénario restent tous candidats pour un observateur qui utilise uniquement leur montant et leur antériorité. Les essais du modèle de lot réattribuable se lancent séparément avec `node --test verify/note-ownership/model.test.mjs`.
