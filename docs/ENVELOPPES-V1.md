# Enveloppes Styx sur Solana

## Ce qui fonctionne en local

Le portefeuille envoie une enveloppe pour un montant net de 1, 2, 3, 4 ou 5 SOL, puis de 5 en 5 jusqu’à 100 SOL. Tous les montants utilisent le même pool. Le destinataire donne son adresse d’enveloppes Styx à l’expéditeur. Celui-ci lui transmet un lien chiffré. Le destinataire l’ouvre avec son identité Styx, vérifie le montant puis confirme la réception.

Le parcours reprend la forme de la V1. La dépense se règle avec le vérificateur STARK V61 du travail T7. L’ancien vérificateur de retrait V1 a un défaut documenté de double dépense. L’instruction de dépôt historique conserve un test de compatibilité distinct.

| Opération | Ce que l’essai vérifie |
| --- | --- |
| Alimenter le pool | Les portes de dépôt publiques acceptent 1, 5, 10, 20, 50 ou 100 SOL. Un solde privé déjà alimenté sert à plusieurs paiements. |
| Envoyer | Le portefeuille vérifie les 24 coupures. Pour 3 SOL nets, il crée une note de 3,00065 SOL. Les frais d’émission de 0,00065 SOL s’ajoutent, soit au minimum 3,00130 SOL de solde privé disponible. Un dépôt unique de 1 SOL depuis un portefeuille vide ne suffit donc pas pour envoyer 1 SOL net. |
| Recevoir | Le lien partagé contient le paiement chiffré pour l’adresse hybride du destinataire. Trois enveloppes créditent successivement 1, 3 et 100 SOL au même destinataire. Son solde privé atteint 104 SOL. L’expéditeur connaît le secret de l’enveloppe qu’il a créée. |
| Retirer | Le destinataire retire exactement 100 SOL vers une nouvelle adresse Solana. Il paie les frais avec le reste de son solde. |
| Remplir un arbre | Le moteur utilise des arbres de 4 194 304 positions et passe à l’arbre suivant une fois que celui-ci est ouvert et financé. Une transaction peut consommer plusieurs positions. |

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
3. **Corrélation du dépôt au retrait.** Les adresses publiques, montants et heures d’entrée et de sortie restent observables. Une mesure en trafic réel doit rendre compte du taux de rapprochements corrects, du délai et du taux de paiements servis. Une coupure rarement utilisée peut être reconnaissable.
4. **Portée des coupures.** Le wallet officiel vérifie le montant demandé pour un lien. La preuve actuelle autorise des valeurs privées dans un intervalle. Imposer les 24 coupures à tout client indépendant exige une contrainte vérifiée par le programme pour les notes d’enveloppes.
5. **Parcours utilisateur.** La simulation établit le règlement de fonds de test. Avant un usage public, il reste à vérifier le parcours avec deux véritables sessions Phantom, mesurer les délais, et faire examiner indépendamment les hypothèses de sécurité de la version retenue.

## Paiement directement au destinataire

Le portefeuille dispose aussi d’une demande de paiement. Dans un pool avec les liens au porteur désactivés, le programme vérifie la dépense de la note ordinaire par STARK et le destinataire découvre son paiement dans son portefeuille. Le test existant a réglé 0,37 SOL de cette façon. Il offre un point de départ pour un lien qui avertit le destinataire d’un paiement déjà acquis. Ce mode change le moment où le destinataire devient propriétaire et le rôle du remboursement après expiration. [Test de paiement sur demande](../packages/pool-core/test/litesvm/real.test.ts)
