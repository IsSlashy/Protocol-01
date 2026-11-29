# Enveloppes Styx sur Solana

## Ce qui fonctionne en local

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

Avec le tampon de preuve et le compte de préparation du relais déjà financés, le modèle V61 prévoit 0,046680160 SOL disponibles pour un paiement simultané, avant la réserve de sécurité. Le premier paiement d’un nouvel opérateur doit aussi financer son compte de préparation de 4 096 octets. Les 0,01 SOL de recette d’une première recharge de 1 SOL ne couvrent donc pas à eux seuls l’avance du relais. Une dotation de lancement appartenant au protocole ou les fonds d’un opérateur indépendant peuvent couvrir le démarrage. Le déploiement des programmes et l’ouverture du pool ont leur propre budget.

L’adresse de trésorerie compilée dans ce binaire est celle du devnet. Avant un déploiement mainnet, la destination des recettes, son contrôle et le financement de démarrage doivent être établis pour le réseau de production. [Autorité de trésorerie](../programs/zk_shielded/src/fee.rs)

Le feu vert mainnet demande deux vérifications distinctes.

1. Avant l’ouverture des dépôts, vérifier la provenance des fonds et les soldes disponibles du déployeur, du relais et du compte de maintenance. Exécuter une recharge, un premier envoi et un retrait avec des fonds de test, vérifier le montant net reçu et constater zéro lamport débité au fondateur. Les frais d’exploitation transitent par des comptes communs à l’activité du protocole pour éviter un virement public du payeur vers le relais à chaque envoi.
2. Sur une période qui comprend des échecs et des jours sans trafic, comparer les frais réellement encaissés avec les dépenses réseau, la maintenance, le RPC et l’hébergement. Le seuil de rentabilité dépend de ces mesures et du volume. Un test sur devnet ne suffit pas à l’établir.

Le garde examine notamment les groupes de portefeuilles éligibles, l’arbre, l’ancienneté et la chronologie des dépôts. Sur le profil enveloppes, les conditions de confidentialité doivent être satisfaites avant de remettre une opération au relais. Le dépôt conserve sa valeur privée pendant l’attente. Dans un pool peu actif cette attente peut durer indéfiniment. Deux comptes techniques ne suffisent pas pour reproduire l’activité de participants indépendants. [Règles du garde](../packages/pool-core/src/guard.ts) · [Décision du portefeuille](../packages/pool-core/src/wallet/core.ts)

Le relais officiel exige lui aussi au moins 20 groupes de déposants admissibles au point de contrôle utilisé par la preuve. Il utilise la signature des dépôts publics, leur premier financeur identifié et les limites de l’arbre. Une fenêtre historique sans attribution vérifiable ne contribue pas au seuil. Vingt groupes observés peuvent appartenir à moins de vingt personnes. Seul le portefeuille dispose de l’historique privé nécessaire pour vérifier, par exemple, si un retrait public correspond exactement à une enveloppe reçue. [Admission du relais](../packages/pool-core/src/relayer/envelopeCrowd.ts)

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

## Attribution d’une ancienne note au shield

Le comportement souhaité est de placer la nouvelle recharge en stock et d’attribuer au déposant un lot de même valeur déjà présent. Le [modèle de référence](../verify/note-ownership/README.md) exerce ce parcours de 1 SOL en mémoire. Le lot conserve son identité pendant que son droit de dépense change. Les notes ordinaires du programme V61 en service engagent leur propriétaire dès leur création. L’émetteur historique de notes de trésorerie conserve pour sa part les moyens de dépenser les notes distribuées. Ces deux versions doivent être distinguées lors d’une mesure. [Propriété V61](../v2/vjs/src/native.rs) · [Émission historique](../apps/web/app/api/issue-note/route.ts)

Pour mettre le nouveau type de note en service, la preuve STARK et le règlement doivent faire respecter ensemble le dépôt, l’attribution, la révocation de l’ancienne autorisation et la conservation de la valeur. Le lot historique ne doit pas devenir un identifiant public commun à la recharge, à l’envoi et au retrait. Une conversion de notes ordinaires existantes doit être autorisée par leurs détenteurs et rendre leur ancienne voie de dépense inutilisable.

Un retrait paie une adresse Solana publique. Si cette adresse envoie ensuite les SOL vers une autre adresse dans Phantom, la seconde transaction révèle directement le lien entre ces deux adresses. Remonter de là au déposant d’entrée est une question distincte. La relecture des captures de l’ancienne V1 a trouvé une occurrence du portefeuille recherché sur le cas `v4-wired` et zéro sur les données couvertes par `v4-relayed`, où il n’y avait encore aucun transfert ultérieur. [Conditions des deux captures](../verify/fixtures/v4-relayed/README.md)

Le [test du retrait et du transfert public suivant](../packages/pool-core/test/litesvm/envelopeExitVisibility.test.ts) utilise le programme ordinaire actuel sur LiteSVM. Il règle 1 SOL entre deux portefeuilles Styx, attend que les conditions de confidentialité soient réunies, retire 0,5 SOL et transfère ensuite 0,49 SOL vers une seconde adresse publique. Les deux dernières adresses figurent dans le même transfert public. Les 61 dépôts identiques de ce scénario restent tous candidats pour un observateur qui utilise uniquement leur montant et leur antériorité. Les huit essais du modèle de lot réattribuable se lancent séparément avec `node --test verify/note-ownership/model.test.mjs`.
