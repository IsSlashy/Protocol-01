/**
 * Every word a user reads about the hold on money just added (finding F12; founder D39 and D42 to D49), mounted as
 * `hold` in en.ts and fr.ts. One file, so that counsel reads one file: these are DRAFTS, none is cleared.
 *
 * Rules of this file (tested in __tests__/lib/holdCopy.test.ts):
 * - no date, no countdown, no estimate of when a hold ends, no percentage and no odds;
 * - the only figures are placeholders read from pool-core at run time: {n} and {of} (HoldView.others and HoldView.of)
 *   and {minutes} (OWN_EXIT_CAP_MAX_SECONDS / 60);
 * - never "perfect", "audited", "untraceable", "unlinkable", "anonymous", "impossible", "guarantee";
 * - a count of wallets is never called a count of people;
 * - the forced send says what the user gives up before anything else.
 *
 * The sentence the user confirms for a forced send is NOT here: it is pool-core's HOLD_FORCE_ACK, shown as it is
 * (the core refuses any other text). `force.sentenceGloss` says the same in the reader's language where it differs.
 */
export const holdEn = {
  add: {
    tab: 'Add money',
    title: 'Add money first, pay later',
    lead: 'A payment from money that has been in your private balance for a while leaves at once. Money you just added is held before it can pay someone else.',
    how: 'After you add money, your wallet holds your payments to other people until two things are true: a number of other wallets (at most {of}) have added money after you, and a length of time has passed. Your wallet picks both in secret. That makes it harder to count back from a payment to your deposit.',
    length: 'The hold has no fixed end. When few people use Styx it can last days or weeks. No date is shown, because a date would give the secret away.',
    whole: 'Each time you add money, the hold covers your whole balance, older money included.',
    force: 'You can always send at once instead. The app then asks you to confirm that the receiver may match that payment to your deposit.',
    request: 'Money added after someone asked you for a payment is never ready for that request. This is why adding money comes first.',
    ownExit: 'Taking money back to your own wallet is not held this way: it leaves within {minutes} minutes. A withdrawal made soon after a deposit can be matched to it by anyone who reads the chain.',
    more: 'How the hold works',
    emptyHint: 'Your private balance is empty. Start here.',
    goSend: 'I have a balance: send a payment',
  },
  line: {
    held: 'Payments to others are held. Other wallets that added money since you did: {n} of {of}.',
    heldShort: 'Held: {n} of {of}',
    secret: 'Your wallet also waits for a length of time. It chose the number and the time in secret, so no end date is shown.',
    notPeople: 'One person can own several of these wallets. The count is not a number of people.',
    share: 'Keep this line to yourself. With the count and the time of a screenshot, the person you pay could find your deposit.',
    afterRequest: 'You added money after this payment was requested. Waiting will not make it ready for this request: the person who asked knows when they asked.',
    afterRequestWays: 'You can send it now and accept that they may match it to your deposit, or pay another time from money added before a request reaches you.',
    details: 'What this means',
  },
  send: {
    heldTitle: 'This payment is held',
    waitButton: 'Send when the hold ends',
    waitNote: 'It leaves by itself once the hold ends, while Styx is open on this device. You can cancel it until it leaves.',
    nowButton: 'Send now',
    forcedReady: 'Sending now. The receiver may match this payment to your deposit.',
    forcedStop: 'Stop',
    forcedChosen: 'You chose to send now. The receiver may match this payment to your deposit.',
    forcedUndo: 'Go back to waiting',
    oneGo: 'The money this adds is held before it can pay. This payment then waits for the hold to end, with no fixed end, unless you choose to send it now.',
    oneGoRequest: 'This payment answers a request, and the money this adds comes after the request. It is never ready for this request: the payment can only leave if you choose "Send now", and the person who asked may then match it to your deposit. To pay a request privately, add money before the request reaches you.',
    waiting: 'Scheduled and held. It leaves by itself once the hold ends.',
    waitingAfterRequest: 'Held, and waiting will not help: the money was added after this request.',
    keepOpen: 'If you close this page, the payment waits on this device and starts again when you open Styx here.',
  },
  force: {
    title: 'Send now, without waiting for the hold?',
    giveUp: 'You added money a short while ago. If this payment leaves now, the receiver may link it to your deposit by its time and its amount. Your deposit is public and shows the wallet that paid it, so the receiver may learn which wallet paid them.',
    keep: 'Nothing else changes: the same payment, the same fee.',
    wait: 'If you wait instead, the payment leaves by itself once the hold ends. The hold has no fixed end.',
    waitAfterRequest: 'Waiting will not help for this request. The other way is to pay from money added before a request reaches you.',
    sentenceLabel: 'To send now, tick the sentence:',
    sentenceGloss: '',
    record: 'Your choice is noted on this device only, with its time. It is not sent anywhere.',
    confirm: 'Send now',
    cancel: 'Keep it held',
    cancelAfterRequest: 'Do not send',
  },
  own: {
    held: 'This withdrawal to your own wallet waits a short time for other wallets. The number it waits for is chosen in secret.',
  },
  pair: {
    held: 'You added money to your Styx balance a short while ago, so this payment into your {name} balance is held.',
    deposit: 'This adds money now and pays right after. Money just added is held, and this payment answers a request, so it only leaves if you choose "Send now". Whoever you then pay on {name} may match that payment to your deposit. To pay privately on {name}, add money on styx.cash ahead of time.',
  },
  frame: {
    held: 'Held: money was added to this balance a short while ago.',
    heldLong: 'Money was added to this balance a short while ago, so this payment is held. Open it on styx.cash to wait for the hold, or to send it now.',
    open: 'Open on styx.cash',
  },
  errors: {
    held: 'this payment is held: money was added to your balance a short while ago',
  },
};

export const holdFr: typeof holdEn = {
  add: {
    tab: 'Ajouter des fonds',
    title: 'Ajoutez des fonds d’abord, payez plus tard',
    lead: 'Un paiement fait avec des fonds présents depuis un moment dans votre solde privé part tout de suite. Les fonds que vous venez d’ajouter sont retenus avant de pouvoir payer quelqu’un d’autre.',
    how: 'Après un ajout de fonds, votre wallet retient vos paiements vers d’autres personnes jusqu’à ce que deux choses soient vraies : un nombre d’autres wallets ({of} au plus) ont ajouté des fonds après vous, et une durée s’est écoulée. Votre wallet choisit les deux en secret. Il devient ainsi plus difficile de remonter d’un paiement à votre dépôt.',
    length: 'La retenue n’a pas de fin fixe. Quand peu de gens utilisent Styx, elle peut durer des jours ou des semaines. Aucune date n’est affichée, car une date révélerait le secret.',
    whole: 'À chaque ajout de fonds, la retenue couvre tout votre solde, fonds plus anciens compris.',
    force: 'Vous pouvez toujours envoyer tout de suite. L’app vous demande alors de confirmer que le destinataire peut relier ce paiement à votre dépôt.',
    request: 'Des fonds ajoutés après qu’on vous a demandé un paiement ne sont jamais prêts pour cette demande. C’est pourquoi l’ajout de fonds vient en premier.',
    ownExit: 'Reprendre des fonds vers votre propre wallet n’est pas retenu de cette façon : le retrait part en {minutes} minutes au plus. Un retrait fait peu après un dépôt peut lui être relié par quiconque lit la chaîne.',
    more: 'Comment fonctionne la retenue',
    emptyHint: 'Votre solde privé est vide. Commencez ici.',
    goSend: 'J’ai un solde : envoyer un paiement',
  },
  line: {
    held: 'Les paiements vers d’autres sont retenus. Autres wallets ayant ajouté des fonds depuis vous : {n} sur {of}.',
    heldShort: 'Retenu : {n} sur {of}',
    secret: 'Votre wallet attend aussi une durée. Il a choisi le nombre et la durée en secret, donc aucune date de fin n’est affichée.',
    notPeople: 'Une seule personne peut posséder plusieurs de ces wallets. Ce compte n’est pas un nombre de personnes.',
    share: 'Gardez cette ligne pour vous. Avec le compte et l’heure d’une capture d’écran, la personne que vous payez pourrait retrouver votre dépôt.',
    afterRequest: 'Vous avez ajouté des fonds après la demande de ce paiement. Attendre ne le rendra pas prêt pour cette demande : la personne qui a demandé sait quand elle l’a fait.',
    afterRequestWays: 'Vous pouvez l’envoyer maintenant en acceptant qu’elle puisse le relier à votre dépôt, ou payer une autre fois avec des fonds ajoutés avant qu’une demande vous parvienne.',
    details: 'Ce que cela veut dire',
  },
  send: {
    heldTitle: 'Ce paiement est retenu',
    waitButton: 'Envoyer à la fin de la retenue',
    waitNote: 'Il part de lui-même à la fin de la retenue, tant que Styx est ouvert sur cet appareil. Vous pouvez l’annuler jusqu’à son départ.',
    nowButton: 'Envoyer maintenant',
    forcedReady: 'Envoi en cours. Le destinataire pourrait relier ce paiement à votre dépôt.',
    forcedStop: 'Arrêter',
    forcedChosen: 'Vous avez choisi d’envoyer maintenant. Le destinataire pourrait relier ce paiement à votre dépôt.',
    forcedUndo: 'Revenir à l’attente',
    oneGo: 'Les fonds ajoutés ici sont retenus avant de pouvoir payer. Ce paiement attend alors la fin de la retenue, sans fin fixe, sauf si vous choisissez de l’envoyer maintenant.',
    oneGoRequest: 'Ce paiement répond à une demande, et les fonds ajoutés ici arrivent après la demande. Ils ne sont jamais prêts pour cette demande : le paiement ne part que si vous choisissez « Envoyer maintenant », et la personne qui a demandé peut alors le relier à votre dépôt. Pour payer une demande en privé, ajoutez des fonds avant que la demande vous parvienne.',
    waiting: 'Programmé et retenu. Il part de lui-même à la fin de la retenue.',
    waitingAfterRequest: 'Retenu, et attendre n’aidera pas : les fonds ont été ajoutés après cette demande.',
    keepOpen: 'Si vous fermez cette page, le paiement attend sur cet appareil et reprend quand vous ouvrez Styx ici.',
  },
  force: {
    title: 'Envoyer maintenant, sans attendre la retenue ?',
    giveUp: 'Vous avez ajouté des fonds il y a peu. Si ce paiement part maintenant, le destinataire peut le relier à votre dépôt par son heure et son montant. Votre dépôt est public et montre le wallet qui l’a payé : le destinataire peut donc apprendre quel wallet l’a payé.',
    keep: 'Rien d’autre ne change : le même paiement, les mêmes frais.',
    wait: 'Si vous attendez, le paiement part de lui-même à la fin de la retenue. La retenue n’a pas de fin fixe.',
    waitAfterRequest: 'Attendre n’aidera pas pour cette demande. L’autre voie est de payer avec des fonds ajoutés avant qu’une demande vous parvienne.',
    sentenceLabel: 'Pour envoyer maintenant, cochez la phrase :',
    sentenceGloss: 'En français : envoyer maintenant, ce paiement peut être relié aux fonds que je viens d’ajouter.',
    record: 'Votre choix est noté sur cet appareil seulement, avec son heure. Il n’est envoyé nulle part.',
    confirm: 'Envoyer maintenant',
    cancel: 'Le laisser retenu',
    cancelAfterRequest: 'Ne pas envoyer',
  },
  own: {
    held: 'Ce retrait vers votre propre wallet attend un court moment d’autres wallets. Le nombre attendu est choisi en secret.',
  },
  pair: {
    held: 'Vous avez ajouté des fonds à votre solde Styx il y a peu : ce paiement vers votre solde {name} est donc retenu.',
    deposit: 'Ceci ajoute des fonds maintenant et paie juste après. Des fonds tout juste ajoutés sont retenus, et ce paiement répond à une demande : il ne part que si vous choisissez « Envoyer maintenant ». La personne que vous payez ensuite sur {name} peut relier ce paiement à votre dépôt. Pour payer en privé sur {name}, ajoutez des fonds sur styx.cash à l’avance.',
  },
  frame: {
    held: 'Retenu : des fonds ont été ajoutés à ce solde il y a peu.',
    heldLong: 'Des fonds ont été ajoutés à ce solde il y a peu : ce paiement est donc retenu. Ouvrez-le sur styx.cash pour attendre la retenue, ou pour l’envoyer maintenant.',
    open: 'Ouvrir sur styx.cash',
  },
  errors: {
    held: 'ce paiement est retenu : des fonds ont été ajoutés à votre solde il y a peu',
  },
};
