/**
 * Every word a user reads about the hold on money just added (finding F12; founder D39, D42 to D57), mounted as
 * `hold` in en.ts and fr.ts. One file, so that counsel reads one file: these are DRAFTS, none is cleared.
 *
 * D54 (founder 2026-11-19): `line.held` is what a screen says by default and carries no figure. The count is
 * `line.count`, shown only once the user unfolds the detail, with `line.share` right after it.
 * D53: `line.amountPayment` and `line.amountBalance` say that the count depends on the amount.
 *
 * Rules of this file (tested in __tests__/lib/holdCopy.test.ts):
 * - no date, no countdown, no percentage and no odds; the one estimate is `queue.estimate`, a whole number of days
 *   from public traffic only (D63), said as an estimate and never as a promise;
 * - the only figures are placeholders filled at run time: {n} and {of} (pool-core's HoldView.others and HoldView.of),
 *   {minutes} (OWN_EXIT_CAP_MAX_SECONDS / 60), {days} (pool-core holdEstimate), the amount the payment on screen
 *   lacks, {missing}, and what the send deposits first to cover it, {deposit};
 * - never "perfect", "audited", "untraceable", "unlinkable", "anonymous", "impossible", "guarantee";
 * - a count of wallets is never called a count of people;
 * - the forced send says what the user gives up before anything else.
 *
 * D50 (founder 2026-11-19): taking money back to the user's own wallet is under the same hold as a payment. Nothing
 * here says any more that a withdrawal of money just added leaves within minutes: `{minutes}` is the exit guard's
 * limit and appears only in sentences about money that is past its hold, or about a send the user forced.
 * D60 (founder 2026-11-27): one exception, the withdrawal to the very wallet that made the deposit. It is not held and
 * `{minutes}` is said of it again, in `own.exempt` and `add.ownExitBack`, and nowhere else. A deposit made through a
 * one-time address was made by that address, not by the user's wallet: the exception does not cover it, and the two
 * sentences say so.
 *
 * Words (repair of 2026-11-19, after the copy review):
 * - the one who holds payments and picks the secrets is "Styx", never "your wallet": in this app "your wallet" is the
 *   connected Solana wallet;
 * - the one who is paid is "the receiver" / "le destinataire", as in v2.ts;
 * - "held" / "retenu" is for the hold on money just added only. In French the noun is "l’attente", never "la
 *   retenue" (which reads as a deduction from a payment); the adjective "retenu" stays;
 * - French says "pourrait" where English says "may", and "argent" for "money".
 *
 * The sentence the user confirms for a forced send is NOT here: it is pool-core's HOLD_FORCE_ACK, shown as it is
 * (the core refuses any other text). `force.sentenceGlossOwn` and `force.sentenceGlossMove` say what it means here.
 *
 * D63, D64 (founder 2026-11-28): a payment from money under its hold is QUEUED with one click and no dialog: Styx
 * keeps it and sends it by itself when the hold ends (`queue.*`), with an arrival estimate in whole days, {days},
 * made from the pool's public traffic only (pool-core holdEstimate: never the deposit's time, the count since it or a
 * draw). A payment to someone else (an address, a request, a link) is never sent before its hold ends: no sentence
 * here offers to. The user's OWN money (a withdrawal to their own wallet, a move between their balances) can be taken
 * back sooner, from one control inside the unfolded detail (`own.takeBack`, `move.nowButton`), behind the dialog
 * (`force.*`, own and move only). The estimate is the one figure besides the count and the minutes of the exit guard.
 * D65 (founder 2026-11-28, OPEN; the interim, reading (a)): a request that money added after it would pay is not
 * queued and no deposit is offered for it (pool-core hold.ts requestFunding decides, the screens only ask). Its words
 * say one thing, plainly: to pay this request privately, the money must already be in the balance before the request
 * (`send.oneGoRequest`, `line.afterRequestWays`, `pair.deposit`, `errors.afterRequest`). They promise no later way.
 */
export const holdEn = {
  add: {
    tab: 'Add money',
    title: 'Add money ahead of time',
    lead: 'A payment from money that is past its hold leaves at once. The hold of a large payment can last much longer than the hold of a small one.',
    how: 'Money you just added is held before it can leave your balance, to pay someone or to go to another wallet of yours. Styx waits until a secret number of other wallets (at most {of}) have added money and a secret length of time has passed. That makes it harder to link what leaves to your deposit.',
    length: 'The hold has no fixed end. With little traffic it can last days or weeks. No date is shown, because a date would give the secret away. A payment you queue shows a rough estimate instead, made from public traffic only.',
    forceShort: 'A payment you make while money is held is queued: Styx sends it by itself when the hold ends.',
    reHoldReady: 'You have money that is ready to pay now. If you add more, your whole balance is held again, the ready part included.',
    reHoldHeld: 'Your balance is held at the moment. Money you add now starts its own hold, and your whole balance waits for the last one to end.',
    whole: 'Each time you add money, your whole balance is held again, older money included.',
    force: 'A payment to someone else is never sent before its hold ends. Only money going back to your own wallet can be taken back sooner, from the withdrawal\'s detail.',
    request: 'Money added after this device saw a payment request is never ready for that request, so it cannot pay it. This is why adding money comes first. Styx only knows the requests shown to it on this device: one you saw elsewhere, or one the receiver sends again in another form, is not covered.',
    ownExit: 'Taking money back to your own wallet is held the same way. You can take it back sooner from the withdrawal\'s detail, and anyone who reads the chain may then match the withdrawal to your deposit. Add only money you can leave here for a while.',
    ownExitBack: 'One exception: money deposited straight from a wallet can go back to that same wallet without the hold, because the chain already shows that wallet on the deposit. It then waits {minutes} minutes at most. A deposit made through a one-time address is not in that case: taking its money back to your wallet is held.',
    paidBefore: 'An address you paid before is not your own wallet: a payment to it is held like any other, and leaves only when its hold ends.',
    more: 'How the hold works',
    emptyHint: 'Your private balance is empty. Start here.',
    goSend: 'I have a balance: send a payment',
    button: 'Add money',
    doneTitle: 'Money added',
    publicLine: 'Adding money is public: each deposit shows its amount, its time and the wallet that paid it. What it is built not to show is which later payment it funds.',
  },
  line: {
    held: 'Held. Money added to this balance is not ready yet, so payments and withdrawals wait.',
    heldOld: 'Held. This money is past the time part of its hold. What holds it now is the amount: too few other wallets that could pay this amount have added money so far.',
    count: 'Other wallets that added money since you did: {n} of at most {of}. The hold ends at a secret number of them and after a secret length of time.',
    amountPayment: 'For this payment, the count is of wallets that could pay this amount. Few wallets can pay a large amount, so a large payment can be held much longer than a small one.',
    amountSummed: 'This balance already sent money to this address. The count is of wallets that could pay the total, what was sent before plus this payment: anyone can add up what one address received. Few wallets can pay a large total, so it can be held much longer than a small payment.',
    partsAlone: 'For a payment to a request or by a link, Styx cannot add up what one receiver got from you. A payment made in several parts is counted part by part, and a receiver who adds the parts up sees their total.',
    amountBalance: 'This count is the one of a small payment. For a larger payment only the wallets that could pay its amount count, so its count can be lower.',
    secret: 'No end date is shown, because a date would give the secret away.',
    notPeople: 'One person can own several of these wallets. The count is not a number of people.',
    share: 'Do not share this count, or a screenshot of it. With the count and the time, the receiver could find your deposit.',
    afterRequest: 'You added money after this request, and the receiver knows when they asked.',
    afterRequestWays: 'To pay this request privately, the money must already be in your balance before the request.',
    details: 'Show the count and what it means',
  },
  send: {
    heldTitle: 'This payment is held',
    // D65 (open, the interim): the title of a request that money added after it would pay; it is not held, it cannot be paid
    requestTitle: 'This request cannot be paid from this balance',
    heldTitleOwn: 'This withdrawal is held',
    forcedStop: 'Stop',
    forcedUndo: 'Go back to the queue',
    forcedReadyOwn: 'Taking it back now. Anyone who reads the chain may match this withdrawal to your deposit.',
    forcedChosenOwn: 'You chose to take it back now. Anyone who reads the chain may match this withdrawal to your deposit.',
    oneGo: 'This adds money first. Money just added is held, so the payment is queued: Styx sends it by itself when the hold ends.',
    oneGoRequest: 'Money added now would come after this request, so it cannot pay it. To pay this request privately, the money must already be in your balance before the request.',
    shortRequest: '{missing} SOL short: your private balance does not cover this request.',
    maturingHeld: 'Money you just added is not ready yet, so this payment is held.',
    shortHeld: '{missing} SOL short: the send first deposits {deposit} SOL from your wallet (public, one signature).',
    waitingAfterRequest: 'Held, and waiting will not help: the money was added after this request.',
    partsHeld: 'While this money is held, the withdrawal in standard parts is not offered: it cannot leave before the hold ends. You can confirm the exact amount; the withdrawal is then queued.',
  },
  force: {
    title: 'Take it back now, before the hold ends?',
    giveUpOwn: 'The money you added is still held. If this withdrawal leaves now, anyone who reads the chain may link it to your deposit by its time and its amount. Both are public, so the wallet you withdraw to may be tied to the wallet your deposit came from.',
    giveUpOwnOld: 'This money is past the time part of its hold; what holds this withdrawal is its amount. If it leaves now, anyone who reads the chain sees an amount that few other wallets could have paid. That narrows down where it can come from, and may tie the wallet you withdraw to to the wallet your deposit came from.',
    giveUpMove: 'Money added to the other balance is still held. If it moves now, anyone who reads the chain may match the move to that deposit by its time. A payment made soon after from the balance open here could then be traced back to that deposit more easily.',
    exitWait: 'After you confirm, it may still wait up to {minutes} minutes before it leaves. You can stop it while it waits.',
    keepOwn: 'Nothing else changes: the same withdrawal, the same fee.',
    keepMove: 'Nothing else changes: the same move, the same fee.',
    waitOwn: 'If you leave it queued, it leaves by itself when the hold ends, while Styx is open on this device. The hold has no fixed end.',
    waitMove: 'If you leave it queued, it moves by itself when the hold ends, while this page stays open. The hold has no fixed end.',
    titleMove: 'Move it now, before the hold ends?',
    sentenceLabelMove: 'To move it now, tick the box next to this sentence:',
    sentenceGlossOwn: 'In this sentence, "this payment" is this withdrawal.',
    sentenceGlossMove: 'In this sentence, "this payment" is this move.',
    confirmMove: 'Move it now',
    cancelOwn: 'Keep it held',
    cancelMove: 'Keep it held',
    sentenceLabel: 'To take it back now, tick the box next to this sentence:',
    tickFirst: 'Tick the box first.',
    record: 'Your choice is noted on this device only, with its time. It is not sent anywhere.',
    confirm: 'Take it back now',
  },
  own: {
    held: 'This withdrawal to your own wallet waits for other wallets, {minutes} minutes at most, then leaves. Nothing was sent yet.',
    heldLinked: 'This payment goes to an address you paid before, or one that funded your deposit wallet. It waits for other wallets, {minutes} minutes at most, then leaves. Nothing was sent yet.',
    exempt: 'This goes back to the wallet this money was added from. The chain already shows that wallet on your deposit, so this withdrawal is not held: it waits {minutes} minutes at most, then leaves. Nothing was sent yet.',
    takeBack: 'Take it back now',
  },
  move: {
    waiting: 'It can only move while this page stays open.',
    nowButton: 'Move it now',
    stop: 'Stop the move',
  },
  pair: {
    held: 'Money you added to your Styx balance is still held, so this payment into your {name} balance is queued: it leaves by itself when the hold ends, while this page stays open.',
    deposit: 'Money added here would come after this request, so it cannot pay it. To fund your {name} balance privately, the money must already be in your Styx balance before you start here.',
  },
  frame: {
    held: 'Held: money added to this balance is not ready yet.',
    heldLong: 'Money added to this balance is still held, so this payment is held. Open it on styx.cash to queue it: it then leaves by itself when the hold ends.',
    heldWithdraw: 'Money added to this balance is still held, so this withdrawal is held. It cannot leave from here before the hold ends.',
    open: 'Open on styx.cash',
  },
  errors: {
    held: 'this payment is held: money added to your balance is not ready yet',
    afterRequest: 'money added after this request cannot pay it; to pay a request privately, the money must already be in your balance before the request',
  },
  queue: {
    button: 'Send when ready',
    buttonOwn: 'Withdraw when ready',
    line: 'Queued. Styx sends it by itself when the hold ends.',
    lineMove: 'Queued. It moves by itself when the hold ends.',
    estimate: 'Estimated: within about {days} days.',
    noEstimate: 'No estimate yet: few wallets that could pay this amount added money in the past week.',
    open: 'It can only leave while Styx is open on this device.',
    how: 'The estimate comes from how many wallets that could pay this amount added money in the past week. It does not use your deposit or the hold\'s secrets, so it is the same for anyone paying this amount now. It is an estimate, not a promise. For an address you paid before it counts this payment alone, so it can be too short.',
  },
};

export const holdFr: typeof holdEn = {
  add: {
    tab: 'Ajouter de l’argent',
    title: 'Ajoutez de l’argent à l’avance',
    lead: 'Un paiement fait avec de l’argent dont l’attente est terminée part tout de suite. L’attente d’un gros paiement peut durer bien plus longtemps que celle d’un petit.',
    how: 'L’argent que vous venez d’ajouter est retenu avant de pouvoir quitter votre solde, que ce soit pour payer quelqu’un ou pour aller vers un autre de vos wallets. Styx attend qu’un nombre secret d’autres wallets ({of} au plus) aient ajouté de l’argent et qu’un temps secret se soit écoulé. Il devient ainsi plus difficile de relier ce qui sort à votre dépôt.',
    length: 'L’attente n’a pas de fin fixe. Avec peu de trafic, elle peut durer des jours ou des semaines. Aucune date n’est affichée : une date révélerait le secret. Un paiement mis en file d’attente montre à la place une estimation grossière, faite à partir du seul trafic public.',
    forceShort: 'Un paiement fait pendant que l’argent est retenu est mis en file d’attente : Styx l’envoie de lui-même à la fin de l’attente.',
    reHoldReady: 'Vous avez de l’argent prêt à payer maintenant. Si vous en ajoutez, tout votre solde est de nouveau retenu, y compris la partie prête.',
    reHoldHeld: 'Votre solde est retenu en ce moment. L’argent que vous ajoutez maintenant commence sa propre attente, et tout votre solde attend la fin de la dernière.',
    whole: 'À chaque ajout d’argent, tout votre solde est de nouveau retenu, argent plus ancien compris.',
    force: 'Un paiement vers quelqu’un d’autre ne part jamais avant la fin de son attente. Seul l’argent qui revient vers votre propre wallet peut être repris plus tôt, depuis le détail du retrait.',
    request: 'L’argent ajouté après que cet appareil a vu une demande de paiement n’est jamais prêt pour cette demande : il ne peut donc pas la payer. C’est pourquoi l’ajout d’argent vient en premier. Styx ne connaît que les demandes qui lui ont été montrées sur cet appareil : une demande vue ailleurs, ou renvoyée par le destinataire sous une autre forme, n’est pas couverte.',
    ownExit: 'Reprendre de l’argent vers votre propre wallet est retenu de la même façon. Vous pouvez le reprendre plus tôt depuis le détail du retrait, et quiconque lit la chaîne pourrait alors relier le retrait à votre dépôt. N’ajoutez que de l’argent que vous pouvez laisser ici un moment.',
    ownExitBack: 'Une exception : l’argent déposé directement depuis un wallet peut revenir vers ce même wallet sans attente, car la chaîne montre déjà ce wallet sur le dépôt. Il attend alors {minutes} minutes au plus. Un dépôt fait par une adresse à usage unique n’est pas dans ce cas : reprendre son argent vers votre wallet est retenu.',
    paidBefore: 'Une adresse que vous avez déjà payée n’est pas votre propre wallet : un paiement vers elle est retenu comme un autre, et ne part qu’à la fin de son attente.',
    more: 'Comment fonctionne l’attente',
    emptyHint: 'Votre solde privé est vide. Commencez ici.',
    goSend: 'J’ai un solde : envoyer un paiement',
    button: 'Ajouter de l’argent',
    doneTitle: 'Argent ajouté',
    publicLine: 'Un ajout d’argent est public : chaque dépôt montre son montant, son heure et le wallet qui l’a payé. Ce qu’il est fait pour ne pas montrer, c’est quel paiement ultérieur il finance.',
  },
  line: {
    held: 'Retenu. L’argent ajouté à ce solde n’est pas encore prêt : les paiements et les retraits attendent.',
    heldOld: 'Retenu. Pour cet argent, la partie « temps » de l’attente est terminée. Ce qui le retient maintenant, c’est le montant : trop peu d’autres wallets capables de payer ce montant ont ajouté de l’argent jusqu’ici.',
    count: 'Autres wallets ayant ajouté de l’argent depuis votre ajout : {n} sur {of} au plus. L’attente prend fin à un nombre secret d’entre eux et après un temps secret.',
    amountPayment: 'Pour ce paiement, le compte est celui des wallets qui pourraient payer ce montant. Peu de wallets peuvent payer un gros montant : un gros paiement peut donc être retenu bien plus longtemps qu’un petit.',
    amountSummed: 'Ce solde a déjà envoyé de l’argent à cette adresse. Le compte est celui des wallets qui pourraient payer le total, ce qui a déjà été envoyé plus ce paiement : n’importe qui peut additionner ce qu’une adresse a reçu. Peu de wallets peuvent payer un gros total : il peut donc être retenu bien plus longtemps qu’un petit paiement.',
    partsAlone: 'Pour un paiement vers une demande ou par un lien, Styx ne peut pas additionner ce qu’un même destinataire a reçu de vous. Un paiement fait en plusieurs fois est compté fois par fois, et un destinataire qui additionne voit le total.',
    amountBalance: 'Ce compte est celui d’un petit paiement. Pour un paiement plus gros, seuls comptent les wallets qui pourraient payer son montant : son compte peut donc être plus bas.',
    secret: 'Aucune date de fin n’est affichée : une date révélerait le secret.',
    notPeople: 'Une seule personne peut posséder plusieurs de ces wallets. Ce compte n’est pas un nombre de personnes.',
    share: 'Ne partagez pas ce compte, ni une capture d’écran qui le montre. Avec le compte et l’heure, le destinataire pourrait retrouver votre dépôt.',
    afterRequest: 'Vous avez ajouté de l’argent après cette demande, et le destinataire sait quand il l’a faite.',
    afterRequestWays: 'Pour payer cette demande en privé, l’argent doit déjà être dans votre solde avant la demande.',
    details: 'Afficher le compte et ce qu’il veut dire',
  },
  send: {
    heldTitle: 'Ce paiement est retenu',
    requestTitle: 'Cette demande ne peut pas être payée depuis ce solde',
    heldTitleOwn: 'Ce retrait est retenu',
    forcedStop: 'Arrêter',
    forcedUndo: 'Revenir à la file d’attente',
    forcedReadyOwn: 'Reprise en cours. Quiconque lit la chaîne pourrait relier ce retrait à votre dépôt.',
    forcedChosenOwn: 'Vous avez choisi de le reprendre maintenant. Quiconque lit la chaîne pourrait relier ce retrait à votre dépôt.',
    oneGo: 'Ceci ajoute d’abord de l’argent. L’argent tout juste ajouté est retenu : le paiement est donc mis en file d’attente, et Styx l’envoie de lui-même à la fin de l’attente.',
    oneGoRequest: 'L’argent ajouté maintenant arriverait après cette demande, donc il ne peut pas la payer. Pour payer cette demande en privé, l’argent doit déjà être dans votre solde avant la demande.',
    shortRequest: 'Il manque {missing} SOL : votre solde privé ne couvre pas cette demande.',
    maturingHeld: 'L’argent que vous venez d’ajouter n’est pas encore prêt, donc ce paiement est retenu.',
    shortHeld: 'Il manque {missing} SOL : l’envoi dépose d’abord {deposit} SOL depuis votre wallet (public, une signature).',
    waitingAfterRequest: 'Retenu, et attendre n’aidera pas : l’argent a été ajouté après cette demande.',
    partsHeld: 'Tant que cet argent est retenu, le retrait en parts standard n’est pas proposé : il ne peut pas partir avant la fin de l’attente. Vous pouvez confirmer le montant exact ; le retrait est alors mis en file d’attente.',
  },
  force: {
    title: 'Le reprendre maintenant, avant la fin de l’attente ?',
    giveUpOwn: 'L’argent que vous avez ajouté est encore retenu. Si ce retrait part maintenant, quiconque lit la chaîne pourrait le relier à votre dépôt par son heure et son montant. Les deux sont publics : le wallet vers lequel vous retirez pourrait donc être rattaché au wallet d’où vient votre dépôt.',
    giveUpOwnOld: 'Pour cet argent, la partie « temps » de l’attente est terminée. Ce qui retient ce retrait, c’est son montant. S’il part maintenant, quiconque lit la chaîne voit un montant que peu d’autres wallets auraient pu payer. Cela réduit le nombre de wallets d’où il peut venir, et pourrait rattacher le wallet vers lequel vous retirez au wallet d’où vient votre dépôt.',
    giveUpMove: 'L’argent ajouté à l’autre solde est encore retenu. S’il se déplace maintenant, quiconque lit la chaîne pourrait relier ce déplacement à ce dépôt par son heure. Un paiement fait peu après depuis le solde ouvert ici pourrait alors être plus facilement rattaché à ce dépôt.',
    exitWait: 'Après votre confirmation, il peut encore attendre jusqu’à {minutes} minutes avant de partir. Vous pouvez l’arrêter pendant ce temps.',
    keepOwn: 'Rien d’autre ne change : le même retrait, les mêmes frais.',
    keepMove: 'Rien d’autre ne change : le même déplacement, les mêmes frais.',
    waitOwn: 'Si vous le laissez en file d’attente, il part de lui-même à la fin de l’attente, tant que Styx est ouvert sur cet appareil. L’attente n’a pas de fin fixe.',
    waitMove: 'Si vous le laissez en file d’attente, il se déplace de lui-même à la fin de l’attente, tant que cette page reste ouverte. L’attente n’a pas de fin fixe.',
    titleMove: 'Le déplacer maintenant, avant la fin de l’attente ?',
    sentenceLabelMove: 'Pour le déplacer maintenant, cochez la case devant cette phrase :',
    sentenceGlossOwn: 'En français : envoyer maintenant : ce retrait peut être relié à l’argent que j’ai ajouté.',
    sentenceGlossMove: 'En français : déplacer maintenant : ce déplacement peut être relié à l’argent que j’ai ajouté.',
    confirmMove: 'Le déplacer maintenant',
    cancelOwn: 'Garder le retrait retenu',
    cancelMove: 'Garder le déplacement retenu',
    sentenceLabel: 'Pour le reprendre maintenant, cochez la case devant cette phrase :',
    tickFirst: 'Cochez d’abord la case.',
    record: 'Votre choix est noté sur cet appareil seulement, avec son heure. Il n’est envoyé nulle part.',
    confirm: 'Le reprendre maintenant',
  },
  own: {
    held: 'Ce retrait vers votre propre wallet attend d’autres wallets, {minutes} minutes au plus, puis part. Rien n’a encore été envoyé.',
    heldLinked: 'Ce paiement va vers une adresse que vous avez déjà payée, ou qui a financé votre wallet de dépôt. Il attend d’autres wallets, {minutes} minutes au plus, puis part. Rien n’a encore été envoyé.',
    exempt: 'Ce retrait revient vers le wallet d’où cet argent a été ajouté. La chaîne montre déjà ce wallet sur votre dépôt : ce retrait n’est donc pas retenu. Il attend {minutes} minutes au plus, puis part. Rien n’a encore été envoyé.',
    takeBack: 'Le reprendre maintenant',
  },
  move: {
    waiting: 'Il ne peut se déplacer que tant que cette page reste ouverte.',
    nowButton: 'Le déplacer maintenant',
    stop: 'Arrêter le déplacement',
  },
  pair: {
    held: 'L’argent ajouté à votre solde Styx est encore retenu : ce paiement vers votre solde {name} est donc mis en file d’attente. Il part de lui-même à la fin de l’attente, tant que cette page reste ouverte.',
    deposit: 'L’argent ajouté ici arriverait après cette demande, donc il ne peut pas la payer. Pour alimenter votre solde {name} en privé, l’argent doit déjà être dans votre solde Styx avant de commencer ici.',
  },
  frame: {
    held: 'Retenu : l’argent ajouté à ce solde n’est pas encore prêt.',
    heldLong: 'L’argent ajouté à ce solde est encore retenu, ce paiement aussi. Ouvrez-le sur styx.cash pour le mettre en file d’attente : il part alors de lui-même à la fin de l’attente.',
    heldWithdraw: 'L’argent ajouté à ce solde est encore retenu, ce retrait aussi. Il ne peut pas partir d’ici avant la fin de l’attente.',
    open: 'Ouvrir sur styx.cash',
  },
  errors: {
    held: 'ce paiement est retenu : l’argent ajouté à votre solde n’est pas encore prêt',
    afterRequest: 'l’argent ajouté après cette demande ne peut pas la payer ; pour payer une demande en privé, l’argent doit déjà être dans votre solde avant la demande',
  },
  queue: {
    button: 'Envoyer dès que possible',
    buttonOwn: 'Retirer dès que possible',
    line: 'En file d’attente. Styx l’envoie de lui-même à la fin de l’attente.',
    lineMove: 'En file d’attente. Il se déplace de lui-même à la fin de l’attente.',
    estimate: 'Estimation : d’ici {days} jours environ.',
    noEstimate: 'Pas encore d’estimation : peu de wallets capables de payer ce montant ont ajouté de l’argent la semaine passée.',
    open: 'Il ne peut partir que si Styx est ouvert sur cet appareil.',
    how: 'L’estimation vient du nombre de wallets capables de payer ce montant qui ont ajouté de l’argent la semaine passée. Elle n’utilise ni votre dépôt ni les secrets de l’attente : elle est la même pour quiconque paie ce montant maintenant. C’est une estimation, pas une promesse. Pour une adresse déjà payée, elle ne compte que ce paiement : elle peut donc être trop courte.',
  },
};
