/**
 * Toutes les valeurs chiffrées de /parcours vivent ici, pour qu'il y ait
 * exactement un endroit à auditer.
 *
 * Règle de la page : aucune valeur n'entre dans ce fichier sans avoir été
 * vérifiée à la source, et chaque valeur porte sa date.
 *
 *  - Relu le 29 septembre 2026 (RECHECKED) : les quatre programmes du chemin
 *    produit, par `getMultipleAccounts` sur api.devnet.solana.com au slot
 *    505 697 136, tous exécutables et leurs données de programme présentes ;
 *    les versions npm, par `npm view` sur registry.npmjs.org (onze paquets
 *    en ligne) ; le nombre de commits, par `git rev-list --count` au commit
 *    869de581 (27 septembre 2026).
 *  - Relu le 8 août 2026 (VERIFIED) : la transaction de preuve STARK, par
 *    `getTransaction` (slot 481 215 821, `err: null`, 809 812 CU), la
 *    visibilité des dépôts GitHub, l'état des sites des clients.
 *
 * Les autres programmes écrits ont été fermés sur devnet le 13 septembre 2026
 * (docs/HISTORY.md) ou supprimés du dépôt le 23 septembre 2026 (README.md,
 * docs/CLAIMS.md K133 et K134).
 *
 * Rien ici n'est sur mainnet. Ce mot n'apparaît sur la page que pour dire
 * qu'il n'y a pas de mainnet.
 */

export const GITHUB = 'https://github.com/IsSlashy';
export const REPO = 'https://github.com/IsSlashy/Protocol-01';
export const EMAIL = 'amirramy.chatbi@gmail.com';

export const explorerUrl = (id: string): string =>
  `https://explorer.solana.com/address/${id}?cluster=devnet`;

export const txUrl = (sig: string): string =>
  `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

export const sourceUrl = (path: string): string => `${REPO}/blob/master/${path}`;

export const npmUrl = (pkg: string): string =>
  `https://www.npmjs.com/package/@protocol-01/${pkg}`;

export const VERIFIED = {
  rpc: 'api.devnet.solana.com',
  slot: '482 140 743',
  date: '8 août 2026',
} as const;

/** La relecture du 29 septembre 2026 : programmes, paquets npm, commits. */
export const RECHECKED = {
  rpc: 'api.devnet.solana.com',
  slot: '505 697 136',
  date: '29 septembre 2026',
  commit: '869de581',
} as const;

/* --- dépôts, par section ----------------------------------------------------
 * Visibilité vérifiée via l'API GitHub le 8 août 2026 : 9 dépôts publics,
 * 3 privés. Un dépôt privé est annoncé comme tel plutôt que présenté comme
 * s'il était ouvrable.
 * -------------------------------------------------------------------------- */

export interface RepoRef {
  label: string;
  href: string;
  visibility: 'public' | 'privé';
  note?: string;
}

export const REPOS = {
  styx: [
    {
      label: 'IsSlashy/Protocol-01',
      href: REPO,
      visibility: 'public' as const,
      note: 'le monorepo entier',
    },
    {
      label: 'programs/',
      href: `${REPO}/tree/master/programs`,
      visibility: 'public' as const,
      note: 'les 4 programmes Anchor en service',
    },
  ],
  stark: [
    {
      label: 'stark/',
      href: `${REPO}/tree/master/stark`,
      visibility: 'public' as const,
      note: 'le prouveur',
    },
    {
      label: 'programs/p01_stark_verifier/',
      href: `${REPO}/tree/master/programs/p01_stark_verifier`,
      visibility: 'public' as const,
      note: 'le vérifieur on-chain',
    },
  ],
  sdk: [
    {
      label: 'packages/',
      href: `${REPO}/tree/master/packages`,
      visibility: 'public' as const,
      note: 'les 8 paquets du dépôt',
    },
    {
      label: 'npm @protocol-01',
      href: 'https://www.npmjs.com/search?q=%40protocol-01',
      visibility: 'public' as const,
      note: '11 en ligne',
    },
  ],
  makora: [
    {
      label: 'IsSlashy/Makora',
      href: `${GITHUB}/Makora`,
      visibility: 'public' as const,
      note: '138 commits, 8 jours',
    },
  ],
  client: [
    {
      label: 'IsSlashy/client_1',
      href: `${GITHUB}/client_1`,
      visibility: 'public' as const,
      note: 'Vegas Corporate Videos, livraison client',
    },
    {
      label: 'IsSlashy/monetise',
      href: `${GITHUB}/monetise`,
      visibility: 'public' as const,
      note: 'MON3TIZE, livraison client',
    },
    {
      label: 'monetise-ashen.vercel.app',
      href: 'https://monetise-ashen.vercel.app',
      visibility: 'public' as const,
      note: 'en ligne',
    },
  ],
  portfolio: [
    {
      label: 'IsSlashy/slashy-exe',
      href: `${GITHUB}/slashy-exe`,
      visibility: 'privé' as const,
      note: 'le code reste fermé',
    },
    {
      label: 'slashy.space',
      href: 'https://slashy.space',
      visibility: 'public' as const,
      note: 'le site est ouvrable',
    },
  ],
  ultrakill: [
    {
      label: 'IsSlashy/ULTRAKILL-DamageTweaker',
      href: `${GITHUB}/ULTRAKILL-DamageTweaker`,
      visibility: 'public' as const,
      note: 'le mod, avec installateur en un clic',
    },
  ],
  autres: [
    {
      label: 'github.com/IsSlashy',
      href: GITHUB,
      visibility: 'public' as const,
      note: 'tous les dépôts',
    },
  ],
} satisfies Record<string, RepoRef[]>;

/* --- bandeau d'ouverture ---------------------------------------------------- */

export const STATS = [
  {
    value: '1 524',
    label: 'commits, monorepo principal',
    source: 'git rev-list --count, commit 869de581, 27 septembre 2026',
  },
  {
    value: '4',
    label: 'programmes vivants sur devnet',
    source: 'getMultipleAccounts, slot 505 697 136, 29 septembre 2026',
  },
  {
    value: '11',
    label: 'paquets npm publiés',
    source: 'npm view, registry.npmjs.org, 29 septembre 2026',
  },
  {
    value: '809 812',
    label: 'unités pour une preuve acceptée',
    source: 'getTransaction, slot 481 215 821, preuve du 4 août 2026',
  },
  {
    value: '4',
    label: 'plateformes clientes livrées',
    source: 'dont deux en pause (README.md)',
  },
] as const;

/* --- programmes Solana ------------------------------------------------------ */

export interface ProgramRow {
  name: string;
  id: string;
  role: string;
  sourcePath?: string;
}

export const PROGRAMS: ProgramRow[] = [
  {
    name: 'p01_stark_verifier',
    id: 'DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs',
    role: "Vérifieur STARK on-chain, écrit à la main : contraintes Poseidon et Merkle sur le corps Goldilocks, test de bas degré FRI, liaison DEEP-ALI hors domaine. Aucune courbe elliptique, aucun setup de confiance.",
    sourcePath: 'programs/p01_stark_verifier/src/lib.rs',
  },
  {
    name: 'zk_shielded',
    id: 'GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c',
    role: "Pool blindé : les dépôts se font à dénomination fixe et sont stockés comme des commitments Poseidon insérés dans un arbre de Merkle, le retrait est conditionné à une preuve STARK. Porte aussi les coffres d'abonnement. 383 comptes de test créés par moi sur devnet, aucun utilisateur.",
    sourcePath: 'programs/zk_shielded/src/lib.rs',
  },
  {
    name: 'p01_relayer',
    id: '2okhzLVr6FEq5jP19KT6VurcSutx2zE4RhkRamrk5WpW',
    role: "Réseau de relayeurs avec mise en jeu : soumission des travaux par morceaux et réputation à décroissance, conçu pour que l'utilisateur ne signe pas lui-même la transaction du pool. Déployé, et plus aucun nœud ne l'opère depuis le 28 août 2026.",
    sourcePath: 'programs/p01_relayer/src/lib.rs',
  },
  {
    name: 'p01_registry',
    id: 'QaQwpvBi1EQpevNE21D2oNBHFsLtoLwa7aXH26zRhQB',
    role: "Registre des services marchands : la seule source publiée à laquelle un SDK peut comparer un coffre d'abonnement pour savoir s'il correspond à une vraie vente.",
    sourcePath: 'programs/p01_registry/src/lib.rs',
  },
];
// p01-fee-splitter (UdxXEvcA…) left this list on 2026-09-14: the program was
// closed on devnet on 2026-09-13 and its crate removed (docs/HANDOFF-2026-09-13.md §11).

/* --- la transaction qui prouve tout ----------------------------------------- */

export const PROOF_TX =
  '2sLVyzPWseoVuCwPoDaZWUPRB8u8NXmmCGTVnBvZnEiJXHkPT1vAzMKMwhhHbPaXPDYSdTw39drzVCgUN49jZiBR';

export const WOTS_TX =
  '3XTeF2sT1htNrTK6yTN3ynmrmqDVzUM7u1iAgkYobTn2GWV8FUXiiQd2fznBhijrWPXVUJd2Ma57orCkPvj5eun5';

/**
 * Les trois jambes du test de bout en bout du 4 août 2026. L'écart de 27 fois
 * entre les deux refus est le résultat intéressant : une forgerie cohérente
 * avec sa propre transcription doit payer tout le FRI avant de mourir, alors
 * qu'une entrée publique trafiquée casse Fiat-Shamir et meurt immédiatement.
 */
export const VERDICTS = [
  {
    leg: 'Preuve honnête',
    verdict: 'ACCEPTÉE',
    kind: 'ok' as const,
    cu: '809 812',
    where: 'les cinq étapes passent',
  },
  {
    leg: 'Preuve forgée, un octet retourné',
    verdict: 'InvalidProof 6003',
    kind: 'warn' as const,
    cu: '542 150',
    where: "meurt après l'étape 3, dans le DEEP puis le FRI",
  },
  {
    leg: 'Entrée publique trafiquée',
    verdict: 'InvalidProof 6003',
    kind: 'warn' as const,
    cu: '19 777',
    where: "meurt sur un désaccord sur z, juste après l'étape 1",
  },
] as const;

/* --- paquets npm ------------------------------------------------------------ */

export interface NpmRow {
  name: string;
  version: string;
  role: string;
}

export const NPM_PACKAGES: NpmRow[] = [
  {
    name: 'merchant-sdk',
    version: '0.1.3',
    role: "Côté marchand : vérifier un paiement ou un abonnement contre sa propre connexion RPC. Sans adaptateur de portefeuille, sans effet réseau à l'import.",
  },
  {
    name: 'specter-sdk',
    version: '0.4.3',
    role: "Adresses furtives et registre de services, échange hybride X25519 plus ML-KEM-768 (version du dépôt 0.5.0, non publiée).",
  },
  {
    name: 'privacy-sdk',
    version: '1.0.5',
    role: "Identité, dénominations, registre et relais, sans aucune instruction de pool (version du dépôt 2.0.0, non publiée). La 1.0.5 publiée contient encore des modules retirés, dont celui d'un programme vidable (audit F27).",
  },
  {
    name: 'privacy-toolkit',
    version: '1.0.4',
    role: "Primitives Poseidon BN254 de l'ancienne conception Groth16. Source retirée du dépôt le 23 septembre 2026, toujours en ligne sur npm.",
  },
  {
    name: 'zk-sdk',
    version: '1.0.2',
    role: "Surface historique du système de preuve. Source retirée du dépôt le 23 septembre 2026, toujours en ligne sur npm.",
  },
  {
    name: 'stark-prover',
    version: '0.1.3',
    role: "Prouveur STARK compilé en WebAssembly. La 0.1.3 publiée précède le vérifieur déployé, qui rejette ses preuves ; la 0.2.0 du dépôt n'est pas encore publiée.",
  },
  {
    name: 'zkspl-sdk',
    version: '0.1.3',
    role: "Soldes SPL confidentiels d'un programme jamais déployé. Source retirée du dépôt le 23 septembre 2026, toujours en ligne sur npm.",
  },
  {
    name: 'p01-js',
    version: '0.3.2',
    role: 'Bouton de paiement marchand et SDK navigateur (version du dépôt 0.4.0, non publiée).',
  },
  {
    name: 'auth-sdk',
    version: '0.1.1',
    role: "« Login with P-01 » : authentification par signature de portefeuille et jetons d'accès.",
  },
  {
    name: 'rpc-config',
    version: '0.1.2',
    role: 'Configuration RPC partagée et bascule de secours entre fournisseurs.',
  },
  {
    name: 'arcium-sdk',
    version: '0.1.2',
    role: "Vestige d'une intégration MPC retirée du protocole le 17 juillet 2026. Source retirée du dépôt le 23 septembre 2026, toujours en ligne sur npm, plus utilisée.",
  },
];

/* --- les quatre mouvements du protocole ------------------------------------- */

export const STEPS = [
  {
    no: '01',
    name: 'Dépôt',
    body: "L'utilisateur dépose une dénomination fixe. Ce que la chaîne enregistre est un commitment Poseidon inséré dans un arbre de Merkle : un haché, pas un propriétaire.",
    metaLabel: 'zk_shielded [source]',
    metaHref: sourceUrl('programs/zk_shielded/src/lib.rs'),
  },
  {
    no: '02',
    name: 'Adresse',
    body: "Le marchand est désigné par le haché de son adresse de collecte, lue dans le registre des services. La dépense publie le nullificateur, la racine et ce haché : ni le commitment du dépôt, ni le portefeuille du payeur.",
    metaLabel: 'p01_registry [source]',
    metaHref: sourceUrl('programs/p01_registry/src/lib.rs'),
  },
  {
    no: '03',
    name: 'Preuve',
    body: "Une preuve STARK établit que le retrait dépense une vraie note de l'arbre, en n'utilisant que des hachés : contraintes Poseidon sur Goldilocks, contrôlées par FRI. Aucune courbe elliptique dans la preuve.",
    metaLabel: 'stark/src/air [source]',
    metaHref: `${REPO}/tree/master/stark/src/air`,
  },
  {
    no: '04',
    name: 'Règlement',
    body: "Le vérifieur on-chain contrôle la preuve à l'intérieur du budget de calcul et libère les fonds. La transaction extérieure reste signée en Ed25519, parce que Solana ne vérifie rien d'autre.",
    metaLabel: "la transaction sur l'explorateur",
    metaHref: txUrl(PROOF_TX),
  },
] as const;

/* --- projets secondaires ----------------------------------------------------- */

export interface ProjectCard {
  name: string;
  status: string;
  statusKind?: 'ok' | 'warn' | 'neutral';
  body: string;
  stack: string;
  links?: { label: string; href: string }[];
}

export const OTHER_PROJECTS: ProjectCard[] = [
  {
    name: 'PQ-Attest',
    status: 'public',
    statusKind: 'ok',
    body: "Journal de transparence post-quantique pour l'inférence IA confidentielle. Journal Merkle en ajout seul au format RFC 6962, signé en SLH-DSA, cosignatures de témoins contre les vues divergentes, vérifieur client en WebAssembly, ancrage on-chain optionnel.",
    stack: 'Rust, WebAssembly, SLH-DSA, X-Wing, RFC 6962, Solana',
    links: [{ label: 'code', href: `${GITHUB}/PQ-Attest-Transparency` }],
  },
  {
    name: 'specter-strk20',
    status: 'public',
    statusKind: 'ok',
    body: "Découverte de destinataire post-quantique (ML-KEM-768) pour le format de chiffrement STRK20. Une seule graine, deux chaînes : Starknet et Solana, vérifié on-chain. Démo de buildathon.",
    stack: 'TypeScript, Starknet, Solana, ML-KEM-768',
    links: [{ label: 'code', href: `${GITHUB}/specter-strk20` }],
  },
  {
    name: 'solana-security-checklist',
    status: 'public',
    statusKind: 'ok',
    body: "Les douze classes de bugs qui vident les programmes Solana, chacune avec le motif vulnérable et le correctif d'une ligne. Anchor et Rust natif. Gratuit, autonome, copiable tel quel.",
    stack: 'Rust, Anchor, documentation technique',
    links: [{ label: 'code', href: `${GITHUB}/solana-security-checklist` }],
  },
  {
    name: 'ZK-KYC, circuit de non-inclusion',
    status: 'conception',
    statusKind: 'neutral',
    body: "Un agent autonome ne peut pas passer de KYC, il n'a pas de passeport. J'ai conçu une conformité par paliers de montant, et surtout écrit le circuit qui prouve qu'une adresse n'est PAS dans une liste de sanctions. Ma première version était fausse : elle acceptait deux feuilles quelconques encadrant l'adresse, ce qui ne prouve rien. Corrigé en engageant une liste chaînée triée dans l'arbre, pour forcer les deux feuilles à être réellement voisines.",
    stack: 'Circom, TypeScript, arbre de Merkle indexé, Poseidon',
    links: [{ label: 'code', href: `${GITHUB}/p01-ows-zkkyc` }],
  },
  {
    name: 'ULTRAKILL DamageTweaker',
    status: 'public',
    statusKind: 'ok',
    body: "Mod BepInEx et Harmony pour un jeu Unity commercial, avec menu en jeu et installateur en un clic qui déploie BepInEx tout seul. À côté, un niveau personnalisé injecté dans le jeu livré via un assemblage de marqueurs écrit pour l'occasion.",
    stack: 'C#, .NET, BepInEx, Harmony, Unity',
    links: [{ label: 'code', href: `${GITHUB}/ULTRAKILL-DamageTweaker` }],
  },
  {
    name: 'Atom Music 4.0',
    status: 'fork public',
    statusKind: 'neutral',
    body: "Client de bureau YouTube Music, forké de th-ch/youtube-music, avec un thème glassmorphique sur mesure et une lecture de fichiers audio locaux écrite de zéro. Trois versions Windows publiées.",
    stack: 'Electron, TypeScript, Vite',
    links: [{ label: 'code', href: `${GITHUB}/Atom-Music-4.0` }],
  },
  {
    name: 'anon0mesh SDK',
    status: 'npm, déprécié',
    statusKind: 'neutral',
    body: "Portage d'un client de relais Solana hors réseau, à l'origine en Python avec un sous-processus Node, vers le mobile et le navigateur. Publié sur npm puis déprécié par son propre auteur.",
    stack: 'TypeScript, Python, Solana',
  },
  {
    name: 'USB-Guardian',
    status: 'public',
    statusKind: 'ok',
    body: "Surveillance des périphériques USB et gestion d'alimentation sous Windows, avec réponses de sécurité automatisées. Écrit contre l'API Windows directement.",
    stack: 'C++, API Windows',
    links: [{ label: 'code', href: `${GITHUB}/USB-Guardian` }],
  },
];

/* --- compétences ------------------------------------------------------------- */

export const SKILLS = [
  {
    title: 'Langages',
    items:
      "TypeScript, Rust, Python, C++, C#, Dart, PHP, Java, SQL. Le Rust et le TypeScript sont ceux que j'utilise tous les jours. Le Rust dont il est question ici est du Rust contraint, compilé pour SBF avec 4 Ko de pile et un plafond de calcul.",
  },
  {
    title: 'On-chain',
    items:
      "Solana et Anchor 0.32, conception de programmes, dérivation de PDA, comptes zéro-copie, mesure de budget de calcul, déploiement et retour arrière vérifiés par hachage. Quinze programmes écrits, quatre vivants sur devnet aujourd'hui.",
  },
  {
    title: 'Cryptographie appliquée',
    items:
      "STARK et FRI, AIR Poseidon sur Goldilocks, arbres de Merkle et engagements, Groth16 et Circom, signatures à base de hachage WOTS+, ML-KEM-768, adresses furtives. Et savoir lire un système de contraintes assez finement pour voir quelle assertion est conditionnée et laquelle ne l'est pas.",
    note: 'Autodidacte, non audité par un tiers.',
  },
  {
    title: 'Front et applications',
    items:
      "Next.js 16 App Router, React 19, Tailwind v4, React Native et Expo, extensions Chrome MV3, Web Workers et WebAssembly dans le navigateur. Le même pipeline de preuve implémenté trois fois, parce que les trois runtimes ne peuvent pas partager un bundle.",
  },
  {
    title: 'Backend et infrastructure',
    items:
      'Node et Bun, Hono, Express, NestJS, GraphQL avec Apollo et TypeORM, PostgreSQL, MongoDB, Redis via Upstash, Docker, Vercel, Railway, Fly.io, GitHub Actions.',
  },
  {
    title: 'Méthode',
    items:
      "Mesurer plutôt qu'affirmer. Un harnais litesvm qui charge le vrai binaire et refuse de publier un chiffre pour un artefact périmé, des passes adverses contre mon propre code, et la règle que le dépôt applique : un test vert n'est une preuve que s'il a été muté.",
  },
] as const;

/* --- parcours ---------------------------------------------------------------- */

export const TIMELINE = [
  {
    when: '2026, en cours',
    role: 'Fondateur et unique développeur',
    org: 'Styx Protocol, anciennement Protocol 01',
    body: "Couche de confidentialité pour Solana. Quinze programmes Anchor écrits, dont quatre vivants sur devnet, un prouveur et un vérifieur STARK écrits à la main, onze paquets publiés sur npm, quatre surfaces clientes, dont deux en pause. Seul, sans levée de fonds.",
  },
  {
    when: '2025, en cours',
    role: 'Développeur freelance',
    org: 'Micro-entreprise Volta',
    body: "Livraisons clientes de bout en bout : un portfolio de vidéaste avec CMS sur mesure, une plateforme de formation pour créateurs de contenu. Cadrage, développement, mise en production.",
  },
  {
    when: '2025',
    role: 'Master Cybersécurité',
    org: 'Epitech',
    body: "Sécurité réseau, tests d'intrusion, analyse de menaces. C'est l'angle qui explique le reste de cette page : les audits adverses que je mène contre mon propre code viennent de là.",
  },
  {
    when: '2023 à 2024',
    role: 'Développeur fullstack et chef de projet cybersécurité',
    org: 'Captn Boat',
    body: "Plateforme d'administration CRM de bout en bout : gestion des clients et des skippers, signature de contrats, personnalisation du site. Coordination d'une équipe transverse, développeurs, QA et parties prenantes.",
  },
  {
    when: '2023',
    role: 'Bachelor ingénierie logicielle',
    org: 'Epitech',
    body: 'Développement fullstack, Angular et Spring Boot.',
  },
  {
    when: '2022 à 2023',
    role: 'Développeur fullstack',
    org: 'Thales, puis Shop My Influence',
    body: "Plateforme SaaS et application mobile menées du cadrage au lancement : périmètre, livrables et indicateurs, pilotage d'une équipe à distance, suivi des risques et des délais. Puis interface de gestion des commandes pour une équipe de production, et optimisation des temps de chargement.",
  },
  {
    when: '2019',
    role: 'Premières lignes de code',
    org: 'En autodidacte',
    body: "Sept ans de développement au total au moment où cette page est écrite.",
  },
] as const;

/* --- registre d'honnêteté ---------------------------------------------------- */

export const LIMITS = [
  {
    label: 'Devnet uniquement',
    body: "Tous les programmes cités tournent sur le devnet Solana. Il n'y a aucun déploiement mainnet, aucun utilisateur en production, et aucun fonds réel nulle part. Le SOL de devnet ne vaut rien, et c'est précisément ce qui rend l'exercice possible.",
  },
  {
    label: 'Aucun audit externe',
    body: "Aucune partie de ce système n'a été auditée par un tiers. Un audit interne, mené par des agents IA, a confirmé 79 constats, dont 1 critique (README.md, Security status). Les chiffres de solidité donnés plus haut sont mes propres mesures, re-dérivées par un second chemin de code indépendant, mais jamais relues par quelqu'un d'autre.",
  },
  {
    label: 'Le point de confiance v1',
    body: "Dans l'échange contre une note ancienne, le déploiement dérive la note qu'il vous remet : il sait laquelle est la vôtre et peut la dépenser tant que vous ne l'avez pas fait. Face à l'émetteur, la foule d'une note émise vaut un (README.md, The issuer).",
  },
  {
    label: 'Ce que la solidité vaut',
    body: "Tel que déployé, par circuit : 41 à 45 bits en décodage unique (théorème), 13 à 16 bits en Johnson BCIKS20, le chiffre de tête, et 45 à 46 bits sous conjecture. Pas 128. Sous Grover, la borne quantique vaut la moitié : 20 à 22 bits en décodage unique. Post-quantique décrit ici le CHOIX des primitives, à base de fonctions de hachage et sans couplages, pas un niveau de sécurité post-quantique quantifié. Chaque chiffre vient du calculateur, avec son régime, dans docs/SECURITY-LEVELS.md.",
  },
  {
    label: 'Liaison dépôt-retrait',
    body: "Depuis l'application web, une note déposée récemment se retire par le circuit 7, qui ne publie aucun commitment : seul l'aveuglement de 63 bits de la note sépare le retrait de son dépôt. Le téléphone republie encore le commitment de la note en entrée publique, comme toute note déposée avant que l'aveuglement soit tiré au hasard : ces retraits-là, n'importe qui peut les apparier à leur dépôt.",
  },
  {
    label: "Ce qui est publié n'est pas à jour",
    body: "Le paquet npm stark-prover 0.1.3 embarque un blob WebAssembly antérieur au vérifieur déployé, et ne peut donc produire aucune preuve que la chaîne accepte. Le code correct existe dans le dépôt (0.2.0), la republication n'a pas eu lieu. Je le signale ici plutôt que de laisser quelqu'un le découvrir.",
  },
  {
    label: "Une seule paire d'yeux",
    body: "Tout ce qui est décrit ici a un seul auteur. C'est la force du dossier et sa faiblesse : personne n'a relu ces choix, et la seule contre-mesure que j'ai trouvée est de m'attaquer moi-même et d'écrire les résultats même quand ils me contredisent.",
  },
] as const;
