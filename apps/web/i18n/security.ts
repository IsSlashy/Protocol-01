/**
 * The words of /security (founder 2026-10-09): who leads security at Styx, how to report a vulnerability, what is in
 * scope and how the protocol is tested today. Mounted as `securityPage` in en.ts and fr.ts.
 *
 * The security lead is named in full on purpose: the founder chose to publish it so that the role can be checked
 * against this page. The contact address is not here: it is a frozen literal in app/security/page.tsx and in
 * public/.well-known/security.txt, and __tests__/pages/SecurityPage.test.tsx holds the two together.
 *
 * Never claimed: an external audit, mainnet, a bug bounty. The attack test of 2026-10-07 is the one the roadmap
 * already cites (v2site.roadmap.v2Desc).
 */
export const securityPageEn = {
  badge: 'Security',
  title: 'Security',
  lastUpdatedLabel: 'Last updated',
  lastUpdatedDate: '2026-10-09',
  contents: 'Contents',
  s1: {
    heading: '1. Security lead',
    p1: 'Amir Ramy Chatbi, known as Slashy, is the founder of Styx Protocol and its security lead.',
    p2: 'Security at Styx is founder-led: one person, with no separate security team. The security lead decides what is tested, reviews every finding and signs off every fix before it ships.',
  },
  s2: {
    heading: '2. Report a vulnerability',
    p1: 'Write to the security lead. Describe the issue, how to reproduce it and what it affects. If your report holds details you would rather not send by plain email, say so in a short message and ask for another channel.',
    p2: 'Test only on Solana devnet, with your own wallets and test SOL. Never against another person’s funds, balance or wallet.',
    p3: 'There is no paid bug-bounty programme today.',
    contactLabel: 'Security contact:',
  },
  s3: {
    heading: '3. Scope',
    p1: 'In scope: the Styx programs on Solana devnet, the payment circuits and the proof verifier, our relayer, the apps at styx.cash and protocol-01.dev, and the SDKs we publish.',
    p2: 'Out of scope: services run by others, such as RPC providers and wallet extensions.',
  },
  s4: {
    heading: '4. How Styx is tested today',
    p1: 'Each phase of the work ends with an internal attack test in which a payment receiver tries to find the payer. The third of these tests, on 2026-10-07, found no link between payer and payee beyond the accepted timing and amount limits.',
    p2: 'Styx has not been externally audited. It runs on Solana devnet only, with test SOL, and there is no mainnet deployment. An external review comes before mainnet.',
  },
  doors: {
    privacy: 'Privacy policy',
    terms: 'Terms',
    home: 'Home',
  },
};

export const securityPageFr: typeof securityPageEn = {
  badge: 'Sécurité',
  title: 'Sécurité',
  lastUpdatedLabel: 'Dernière mise à jour',
  lastUpdatedDate: '2026-10-09',
  contents: 'Sommaire',
  s1: {
    heading: '1. Responsable de la sécurité',
    p1: 'Amir Ramy Chatbi, connu sous le nom de Slashy, est le fondateur de Styx Protocol et son responsable de la sécurité.',
    p2: 'La sécurité de Styx est menée par le fondateur : une seule personne, sans équipe de sécurité séparée. Le responsable de la sécurité décide de ce qui est testé, examine chaque constat et valide chaque correction avant sa mise en ligne.',
  },
  s2: {
    heading: '2. Signaler une vulnérabilité',
    p1: 'Écrivez au responsable de la sécurité. Décrivez le problème, comment le reproduire et ce qu’il touche. Si votre signalement contient des détails que vous préférez ne pas envoyer par simple e-mail, dites-le dans un court message et demandez un autre canal.',
    p2: 'Testez uniquement sur le devnet Solana, avec vos propres portefeuilles et des SOL de test. Jamais contre les fonds, le solde ou le portefeuille d’une autre personne.',
    p3: 'Il n’existe pas de programme de bug bounty rémunéré aujourd’hui.',
    contactLabel: 'Contact sécurité :',
  },
  s3: {
    heading: '3. Périmètre',
    p1: 'Dans le périmètre : les programmes Styx sur le devnet Solana, les circuits de paiement et le vérifieur de preuves, notre relais, les applications sur styx.cash et protocol-01.dev, et les SDK que nous publions.',
    p2: 'Hors périmètre : les services exploités par d’autres, comme les fournisseurs RPC et les extensions de portefeuille.',
  },
  s4: {
    heading: '4. Comment Styx est testé aujourd’hui',
    p1: 'Chaque phase du travail se termine par un test d’attaque interne dans lequel un destinataire de paiement cherche à retrouver le payeur. Le troisième de ces tests, le 2026-10-07, n’a trouvé aucun lien entre payeur et destinataire au-delà des limites acceptées d’horaire et de montant.',
    p2: 'Styx n’a pas fait l’objet d’un audit externe. Il tourne uniquement sur le devnet Solana, avec des SOL de test, et il n’existe aucun déploiement sur le mainnet. Une revue externe aura lieu avant le mainnet.',
  },
  doors: {
    privacy: 'Politique de confidentialité',
    terms: 'Conditions',
    home: 'Accueil',
  },
};
