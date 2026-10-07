/**
 * The site's words around Styx v2 with the switch on (docs essentials, 2026-10-07): the status line of the content
 * pages, the v2 chapter of /docs, the roadmap's v2 rows, the notes on the v1 white paper and the v1 explorer, the
 * changelog page, the claim card's landing line. Mounted as `v2site` in en.ts and fr.ts.
 *
 * Every figure says where and when it was measured or set (sources: v2-run WP10-DEPLOY.md, MAINNET-BUDGET.md, the
 * launch logs of 2026-10-07, pool-core constants.ts). The home and the app never say "v1" or "v2" (founder
 * 2026-10-04); the content pages may. Never claimed: protection against timing in quiet periods (founder point 82),
 * an external audit, mainnet, or a post-quantum property beyond the static-address records (ML-KEM-768 + X25519).
 */
export const v2SiteEn = {
  hero: {
    desc3: 'Any amount up to 10 SOL, paid from a private balance. Hash-based proofs, checked on chain. Live on Solana devnet since 2026-10-07, test SOL only.',
  },
  home: {
    devnetShort: 'Solana devnet, live since 2026-10-07. Test SOL, not real funds. Not externally audited.',
  },
  app: {
    devnetBody: 'Live on Solana devnet since 2026-10-07. Test SOL, not real funds. Not externally audited, and there is no mainnet deployment. Anything you move here you should be able to afford to lose.',
  },
  status: {
    tag: 'Devnet only',
    body: 'Styx v2 has run on Solana devnet since 2026-10-07. Test SOL, no real funds. Not externally audited. v1 stays on devnet as the fallback and will not go to mainnet.',
  },
  footer: {
    caveat: 'Live on Solana devnet since 2026-10-07. Test SOL, no real funds. Not externally audited.',
    changelog: 'Changelog',
  },
  docs: {
    navGroup: 'Styx v2',
    title: 'Styx v2 on devnet',
    lede: 'Since 2026-10-07, styx.cash runs Styx v2 on Solana devnet: one private balance that pays any amount up to 10 SOL, to a Styx address, a payment request, a link or a Solana address. The chapters after this one describe v1.',
    statusTitle: 'Status on 2026-10-07',
    statusBody: 'Live on Solana devnet since 2026-10-07: test SOL, no real funds, no mainnet deployment. Not externally audited. On devnet, most of the crowd you hide in is our own test wallets. v1 stays deployed on devnet as the fallback.',
    todayTitle: 'What the app does today',
    today1: 'Your private balance opens by itself. Connecting asks for two signatures: one makes your keys, one unlocks the copy of your private balance kept encrypted in this browser. Neither sends a transaction, moves funds or costs anything. The balance then syncs in the background.',
    today2: 'Later, the app asks you to write down 24 words. Those words alone restore the private balance in another browser: no file is needed.',
    today3: 'Sends leave at once. Before each send the app counts the people who deposited since your own deposits. Below 20, it says in one line that the receiver could match this payment by its time, and sends it anyway. In quiet periods, a receiver who knows the amount and the minute could pair your payment with your deposit.',
    today4: 'Withdrawals to your own wallets keep their protection: to the wallet you connected, to a wallet you withdrew to before, or to a wallet that funded your deposits. The app warns when the amount would match a payment you received, offers a different amount, and spreads the withdrawal over time.',
    today5: 'A payment link works like cash: whoever holds it can claim it, with no wallet. The sender can see when it is claimed, and takes it back if it expires unclaimed.',
    today6: 'A payment request lets someone pay into your private balance, the amount set by you or chosen by the payer.',
    today7: 'v1 notes of 0.1, 1 or 10 SOL that you already hold count in your balance and move into v2 when a send needs them.',
    figuresTitle: 'Figures, set or measured on devnet',
    depositLabel: 'Deposit sizes',
    depositValue: '0.005 to 5 SOL',
    depositNote: 'Ten sizes: 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2 and 5 SOL. Each deposit is public: its size, its time and the wallet that paid it. Pool settings, devnet, 2026-10-04.',
    depositFeeLabel: 'Deposit fee',
    depositFeeValue: '1 %',
    depositFeeNote: 'Of each deposit, to the Styx treasury, plus the Solana fee of the deposit (0.000005 SOL) and 0.000000469 SOL to the pool’s fee pot. Pool settings, devnet, 2026-10-04.',
    payFeeLabel: 'Payment fee',
    payFeeValue: '0.00065 SOL',
    payFeeNote: 'Per payment or withdrawal, from your private balance. Our relayer pays the Solana fees of the transactions behind it: 60.7 per payment on average over 30 payments (devnet, 2026-10-05).',
    capLabel: 'Limits',
    capValue: '10 SOL',
    capNote: 'At most per payment. A withdrawal to a Solana address starts at 0.0016 SOL and moves on a 0.0001 SOL grid.',
    freshLabel: 'A fresh deposit',
    freshValue: 'about 3 min',
    freshNote: 'Before it can be spent: the pool’s next checkpoint must include it. One checkpoint every 750 slots, 179 s at the devnet slot time measured on 2026-10-05 (238.4 ms).',
    speedLabel: 'Click to landing',
    speedValue: '20.0 s',
    speedNote: 'Median of 30 payments from a funded balance through our hosted worker, p90 33.0 s (devnet, 2026-10-06, before the private route was on). One payment through the private route: 32.5 s (2026-10-07). Two withdrawals: 23.3 s and 24.4 s (2026-10-07). From an empty private balance, the deposit included: 134 s for one payment, which left 108 s after the click, once a checkpoint held its deposit (2026-10-07).',
    programsTitle: 'Programs on devnet',
    poolLabel: 'Pool program (zk_shielded)',
    poolNote: 'Upgraded for v2 on 2026-10-04, last upgraded on 2026-10-06. It still holds the v1 pools.',
    verifierLabel: 'Proof verifier (p01_stark_verifier_v2)',
    verifierNote: 'Deployed on 2026-10-04, last upgraded on 2026-10-06.',
    builtTitle: 'How it is built',
    built1: 'Proofs: hash-based STARKs, with no trusted setup. Your browser computes each proof; the verifier program checks it in full on chain, over the transactions our relayer submits. No committee and no hardware enclave is involved.',
    built2: 'The hash is Poseidon2 with a four-element fingerprint, and the verifier draws its challenges from a cubic extension field: the design answer to v1’s findings F2 and F52. Not externally audited.',
    built3: 'A payment to a Styx address: the receiver’s note is sealed with post-quantum encryption, ML-KEM-768, combined with X25519. Every record on chain has the same size and shape, whatever it holds.',
    built4: 'Your own records, your change and your deposits, are hidden under keys derived from your private balance’s random secret. That hiding rests on the hash function: it is computational, not unconditional.',
    built5: 'Solana signatures stay Ed25519: your wallet signs your deposits. Our relayer signs and pays each payment, so your wallet does not sign it.',
    limitsTitle: 'What v2 does not hide',
    changelogLead: 'Every change since v1, with the test or the devnet log behind each line:',
    changelogLink: 'the v2 changelog',
  },
  roadmap: {
    v2Desc: 'Live on Solana devnet at styx.cash since 2026-10-07: one private balance that pays any amount up to 10 SOL. Built on security profile R: the Poseidon2 hash, a four-element fingerprint, verifier challenges from a cubic extension field and a new verifier program. Still in progress: the fixes from the internal attack tests of 2026-10-07, a new test round, and the external review.',
    mainnetDesc: 'Mainnet is for v2 only, after the external review, an attack test on the new record format, and a pass that trims the programs’ size and launch cost. v1 never goes to mainnet.',
  },
  whitepaper: {
    v1Title: 'This paper describes v1',
    v1Body: 'It was written before Styx v2, which has run on Solana devnet since 2026-10-07. What v2 changes is in the changelog; the v2 white paper comes next.',
    changelogLink: 'Read the v2 changelog',
  },
  founder: {
    v2programs: 'zk_shielded and p01_stark_verifier_v2 run Styx v2; p01_stark_verifier and p01_registry serve v1, and p01_relayer is deployed and not operated.',
    v2circuits: 'The eight v1 circuits and the one v2 payment circuit.',
  },
  explorer: {
    v1Note: 'The figures below count the v1 pools. Styx v2 has run on devnet since 2026-10-07; its own counter comes next.',
  },
  changelog: {
    overline: 'Styx Protocol · Changelog',
    englishOnly: 'In English',
  },
  claim: {
    landing: 'This payment is still landing: it can be claimed once the pool’s next checkpoint holds it, usually within a few minutes. The app tries again by itself; keep this page open.',
    landingStill: 'This payment has still not landed after {minutes} minutes. Try again later: the link stays valid until it expires.',
  },
};

export const v2SiteFr: typeof v2SiteEn = {
  hero: {
    desc3: 'N’importe quel montant jusqu’à 10 SOL, payé depuis un solde privé. Des preuves fondées sur le hachage, vérifiées on-chain. En ligne sur le devnet Solana depuis le 2026-10-07, SOL de test uniquement.',
  },
  home: {
    devnetShort: 'Devnet Solana, en ligne depuis le 2026-10-07. Des SOL de test, pas de vrais fonds. Pas d’audit externe.',
  },
  app: {
    devnetBody: 'En ligne sur le devnet Solana depuis le 2026-10-07. Des SOL de test, pas de vrais fonds. Pas d’audit externe, et aucun déploiement sur le mainnet. Ne déplacez ici que ce que vous pouvez vous permettre de perdre.',
  },
  status: {
    tag: 'Devnet uniquement',
    body: 'Styx v2 tourne sur le devnet Solana depuis le 2026-10-07. SOL de test, aucun fonds réel. Pas d’audit externe. La v1 reste sur le devnet en solution de repli et n’ira pas sur le mainnet.',
  },
  footer: {
    caveat: 'En ligne sur le devnet Solana depuis le 2026-10-07. SOL de test, aucun fonds réel. Pas d’audit externe.',
    changelog: 'Journal des versions',
  },
  docs: {
    navGroup: 'Styx v2',
    title: 'Styx v2 sur le devnet',
    lede: 'Depuis le 2026-10-07, styx.cash fait tourner Styx v2 sur le devnet Solana : un seul solde privé qui paie n’importe quel montant jusqu’à 10 SOL, vers une adresse Styx, une demande de paiement, un lien ou une adresse Solana. Les chapitres suivants décrivent la v1.',
    statusTitle: 'État au 2026-10-07',
    statusBody: 'En ligne sur le devnet Solana depuis le 2026-10-07 : SOL de test, aucun fonds réel, aucun déploiement sur le mainnet. Pas d’audit externe. Sur le devnet, la foule dans laquelle vous vous cachez est surtout faite de nos propres portefeuilles de test. La v1 reste déployée sur le devnet en solution de repli.',
    todayTitle: 'Ce que fait l’application aujourd’hui',
    today1: 'Votre solde privé s’ouvre tout seul. La connexion demande deux signatures : l’une crée vos clés, l’autre déverrouille la copie de votre solde privé gardée chiffrée dans ce navigateur. Aucune n’envoie de transaction, ne déplace de fonds ni ne coûte quoi que ce soit. Le solde se synchronise ensuite en arrière-plan.',
    today2: 'Plus tard, l’application vous demande de noter 24 mots. Ces mots suffisent à restaurer le solde privé dans un autre navigateur : aucun fichier n’est nécessaire.',
    today3: 'Les envois partent tout de suite. Avant chaque envoi, l’application compte les personnes qui ont déposé depuis vos propres dépôts. En dessous de 20, elle dit en une ligne que le destinataire pourrait relier ce paiement par son horaire, et l’envoie quand même. Aux heures calmes, un destinataire qui connaît le montant et la minute pourrait associer votre paiement à votre dépôt.',
    today4: 'Les retraits vers vos propres portefeuilles gardent leur protection : vers le portefeuille connecté, vers un portefeuille où vous avez déjà retiré, ou vers un portefeuille qui a financé vos dépôts. L’application prévient quand le montant correspondrait à un paiement reçu, propose un autre montant et étale le retrait dans le temps.',
    today5: 'Un lien de paiement fonctionne comme de l’argent liquide : quiconque le détient peut le réclamer, sans portefeuille. L’expéditeur voit quand il est réclamé, et le reprend s’il expire sans l’avoir été.',
    today6: 'Une demande de paiement permet à quelqu’un de payer sur votre solde privé, au montant que vous fixez ou que le payeur choisit.',
    today7: 'Les notes v1 de 0,1, 1 ou 10 SOL que vous détenez déjà comptent dans votre solde et passent en v2 quand un envoi en a besoin.',
    figuresTitle: 'Chiffres, fixés ou mesurés sur le devnet',
    depositLabel: 'Tailles de dépôt',
    depositValue: '0,005 à 5 SOL',
    depositNote: 'Dix tailles : 0,005, 0,01, 0,02, 0,05, 0,1, 0,2, 0,5, 1, 2 et 5 SOL. Chaque dépôt est public : sa taille, son heure et le portefeuille qui l’a payé. Réglages du pool, devnet, 2026-10-04.',
    depositFeeLabel: 'Frais de dépôt',
    depositFeeValue: '1 %',
    depositFeeNote: 'De chaque dépôt, versé à la trésorerie de Styx, plus les frais Solana du dépôt (0,000005 SOL) et 0,000000469 SOL à la caisse de frais du pool. Réglages du pool, devnet, 2026-10-04.',
    payFeeLabel: 'Frais de paiement',
    payFeeValue: '0,00065 SOL',
    payFeeNote: 'Par paiement ou retrait, prélevés sur votre solde privé. Notre relais paie les frais Solana des transactions qui le portent : 60,7 par paiement en moyenne sur 30 paiements (devnet, 2026-10-05).',
    capLabel: 'Limites',
    capValue: '10 SOL',
    capNote: 'Au plus par paiement. Un retrait vers une adresse Solana commence à 0,0016 SOL et avance par pas de 0,0001 SOL.',
    freshLabel: 'Un dépôt récent',
    freshValue: 'environ 3 min',
    freshNote: 'Avant de pouvoir être dépensé : le prochain point de contrôle du pool doit l’inclure. Un point de contrôle tous les 750 slots, soit 179 s au temps de slot du devnet mesuré le 2026-10-05 (238,4 ms).',
    speedLabel: 'Du clic à l’arrivée',
    speedValue: '20,0 s',
    speedNote: 'Médiane de 30 paiements depuis un solde approvisionné, via notre worker hébergé, p90 33,0 s (devnet, 2026-10-06, avant l’activation de la route privée). Un paiement par la route privée : 32,5 s (2026-10-07). Deux retraits : 23,3 s et 24,4 s (2026-10-07). Depuis un solde privé vide, dépôt compris : 134 s pour un paiement, parti 108 s après le clic, une fois son dépôt inclus dans un point de contrôle (2026-10-07).',
    programsTitle: 'Programmes sur le devnet',
    poolLabel: 'Programme du pool (zk_shielded)',
    poolNote: 'Mis à jour pour la v2 le 2026-10-04, dernière mise à jour le 2026-10-06. Il contient toujours les pools v1.',
    verifierLabel: 'Vérifieur de preuves (p01_stark_verifier_v2)',
    verifierNote: 'Déployé le 2026-10-04, dernière mise à jour le 2026-10-06.',
    builtTitle: 'Comment c’est construit',
    built1: 'Les preuves : des STARK fondés sur le hachage, sans trusted setup. Votre navigateur calcule chaque preuve ; le programme vérifieur la contrôle en entier on-chain, au fil des transactions que soumet notre relais. Aucun comité ni enclave matérielle n’intervient.',
    built2: 'Le hachage est Poseidon2, avec une empreinte de quatre éléments, et le vérifieur tire ses défis d’une extension cubique du corps : la réponse de conception aux constats F2 et F52 de la v1. Pas d’audit externe.',
    built3: 'Un paiement vers une adresse Styx : la note du destinataire est scellée avec un chiffrement post-quantique, ML-KEM-768, combiné à X25519. Chaque enregistrement on-chain a la même taille et la même forme, quel que soit son contenu.',
    built4: 'Vos propres enregistrements, votre monnaie rendue et vos dépôts, sont masqués sous des clés dérivées du secret aléatoire de votre solde privé. Ce masquage repose sur la fonction de hachage : il est calculatoire, pas inconditionnel.',
    built5: 'Les signatures Solana restent en Ed25519 : votre portefeuille signe vos dépôts. Notre relais signe et paie chaque paiement, donc votre portefeuille ne le signe pas.',
    limitsTitle: 'Ce que la v2 ne cache pas',
    changelogLead: 'Chaque changement depuis la v1, avec le test ou le journal devnet derrière chaque ligne :',
    changelogLink: 'le journal des versions v2',
  },
  roadmap: {
    v2Desc: 'En ligne sur le devnet Solana à styx.cash depuis le 2026-10-07 : un seul solde privé qui paie n’importe quel montant jusqu’à 10 SOL. Construite sur le profil de sécurité R : le hachage Poseidon2, une empreinte de quatre éléments, des défis du vérifieur tirés d’une extension cubique et un nouveau programme vérifieur. Encore en cours : les corrections issues des tests d’attaque internes du 2026-10-07, une nouvelle série de tests et la revue externe.',
    mainnetDesc: 'Le mainnet est réservé à la v2, après la revue externe, un test d’attaque sur le nouveau format d’enregistrement et une passe qui réduit la taille des programmes et le coût de lancement. La v1 n’ira jamais sur le mainnet.',
  },
  whitepaper: {
    v1Title: 'Ce livre blanc décrit la v1',
    v1Body: 'Il a été écrit avant Styx v2, qui tourne sur le devnet Solana depuis le 2026-10-07. Ce que change la v2 est dans le journal des versions ; le livre blanc v2 suit.',
    changelogLink: 'Lire le journal des versions v2',
  },
  founder: {
    v2programs: 'zk_shielded et p01_stark_verifier_v2 font tourner Styx v2 ; p01_stark_verifier et p01_registry servent la v1, et p01_relayer est déployé mais pas exploité.',
    v2circuits: 'Les huit circuits v1 et le circuit de paiement v2.',
  },
  explorer: {
    v1Note: 'Les chiffres ci-dessous comptent les pools v1. Styx v2 tourne sur le devnet depuis le 2026-10-07 ; son propre compteur suit.',
  },
  changelog: {
    overline: 'Styx Protocol · Journal des versions',
    englishOnly: 'En anglais',
  },
  claim: {
    landing: 'Ce paiement est encore en train d’arriver : il pourra être réclamé dès que le prochain point de contrôle du pool l’inclura, en général en quelques minutes. L’application réessaie toute seule ; gardez cette page ouverte.',
    landingStill: 'Ce paiement n’est toujours pas arrivé après {minutes} minutes. Réessayez plus tard : le lien reste valable jusqu’à son expiration.',
  },
};
