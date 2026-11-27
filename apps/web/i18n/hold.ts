/**
 * Every word a user reads about the hold on money just added (finding F12; founder D39, D42 to D57), mounted as
 * `hold` in en.ts and fr.ts. One file, so that counsel reads one file: these are DRAFTS, none is cleared.
 *
 * D54 (founder 2026-11-19): `line.held` is what a screen says by default and carries no figure. The count is
 * `line.count`, shown only once the user unfolds the detail, with `line.share` right after it.
 * D53: `line.amountPayment` and `line.amountBalance` say that the count depends on the amount.
 *
 * Rules of this file (tested in __tests__/lib/holdCopy.test.ts):
 * - no date, no countdown, no estimate of when a hold ends, no percentage and no odds;
 * - the only figures are placeholders filled at run time: {n} and {of} (pool-core's HoldView.others and HoldView.of),
 *   {minutes} (OWN_EXIT_CAP_MAX_SECONDS / 60), and the two amounts of the payment on screen, {missing} and {deposit};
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
 * (the core refuses any other text). `force.sentenceGloss` says the same in the reader's language where it differs.
 */
export const holdEn = {
  add: {
    tab: 'Add money',
    title: 'Add money ahead of time',
    lead: 'A payment from money that is past its hold leaves at once. The hold of a large payment can last much longer than the hold of a small one.',
    how: 'Money you just added is held before it can leave your balance, to pay someone or to go to another wallet of yours. Styx waits until a secret number of other wallets (at most {of}) have added money and a secret length of time has passed. That makes it harder to link what leaves to your deposit.',
    length: 'The hold has no fixed end. With little traffic it can last days or weeks. No date is shown, because a date would give the secret away.',
    forceShort: 'You can always send at once instead.',
    reHoldReady: 'You have money that is ready to pay now. If you add more, your whole balance is held again, the ready part included.',
    reHoldHeld: 'Your balance is held at the moment. Money you add now starts its own hold, and your whole balance waits for the last one to end.',
    whole: 'Each time you add money, your whole balance is held again, older money included.',
    force: 'If you send at once, the app asks you to confirm that the receiver may match that payment to your deposit.',
    request: 'Money added after this device saw a payment request is never ready for that request. This is why adding money comes first. Styx only knows the requests shown to it on this device: one you saw elsewhere, or one the receiver sends again in another form, is not covered.',
    ownExit: 'Taking money back to your own wallet is held the same way. To take it back sooner you have to send at once, and anyone who reads the chain may then match the withdrawal to your deposit. Add only money you can leave here for a while.',
    ownExitBack: 'One exception: money deposited straight from a wallet can go back to that same wallet without the hold, because the chain already shows that wallet on the deposit. It then waits {minutes} minutes at most. A deposit made through a one-time address is not in that case: taking its money back to your wallet is held.',
    paidBefore: 'An address you paid before is not your own wallet: a payment to it is held like any other.',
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
    afterRequest: 'You added money after this payment was requested. Waiting will not make it ready for this request: the receiver knows when they asked.',
    afterRequestWays: 'You can send it now and accept that the receiver may match it to your deposit, or pay another time from money added before a request reaches you.',
    details: 'Show the count and what it means',
  },
  send: {
    heldTitle: 'This payment is held',
    heldTitleOwn: 'This withdrawal is held',
    waitButton: 'Wait for the hold to end',
    waitNote: 'It leaves once the hold has ended and Styx is open on this device. You can close this page: it starts again when you open Styx here. You can cancel until it leaves.',
    nowButton: 'Send now',
    forcedReady: 'Sending now. The receiver may match this payment to your deposit.',
    forcedStop: 'Stop',
    forcedChosen: 'You chose to send now. The receiver may match this payment to your deposit.',
    forcedUndo: 'Go back to waiting',
    forcedReadyOwn: 'Sending now. Anyone who reads the chain may match this withdrawal to your deposit.',
    forcedChosenOwn: 'You chose to send now. Anyone who reads the chain may match this withdrawal to your deposit.',
    oneGo: 'This adds money first. Money just added is held, so the payment waits for the hold to end unless you choose to send it now.',
    oneGoRequest: 'This money arrives after the request, so it is never ready for this request: waiting will not help. If you send it now, the receiver may match it to your deposit. To pay a request privately, the money must be in your balance before you open the request.',
    shortRequest: '{missing} SOL short. This adds {deposit} SOL from your wallet (public, one signature). The payment then stays held until you choose "Send now".',
    buttonRequest: 'Add money and hold the payment',
    waiting: 'Scheduled and held. It leaves by itself once the hold ends.',
    waitingAfterRequest: 'Held, and waiting will not help: the money was added after this request.',
    partsHeld: 'While this money is held, the withdrawal in standard parts is not offered: it cannot leave before the hold ends. You can confirm the exact amount, then wait or send it now.',
  },
  force: {
    title: 'Send now, before the hold ends?',
    titleAfterRequest: 'Send this payment now?',
    giveUp: 'The money you added is still held. If this payment leaves now, the receiver may link it to your deposit by its time and its amount. Your deposit is public and shows the wallet it came from, so the receiver may learn which wallet paid them.',
    giveUpOwn: 'The money you added is still held. If this withdrawal leaves now, anyone who reads the chain may link it to your deposit by its time and its amount. Both are public, so the wallet you withdraw to may be tied to the wallet your deposit came from.',
    giveUpOld: 'This money is past the time part of its hold; what holds this payment is its amount. If it leaves now, the receiver sees an amount that few other wallets could have paid. That narrows down who can have sent it, and may point to your deposit and the wallet it came from.',
    giveUpOwnOld: 'This money is past the time part of its hold; what holds this withdrawal is its amount. If it leaves now, anyone who reads the chain sees an amount that few other wallets could have paid. That narrows down where it can come from, and may tie the wallet you withdraw to to the wallet your deposit came from.',
    giveUpMove: 'Money added to the other balance is still held. If it moves now, anyone who reads the chain may match the move to that deposit by its time. A payment made soon after from the balance open here could then be traced back to that deposit more easily.',
    exitWait: 'After you confirm, it may still wait up to {minutes} minutes before it leaves. You can stop it while it waits.',
    keep: 'Nothing else changes: the same payment, the same fee.',
    keepOwn: 'Nothing else changes: the same withdrawal, the same fee.',
    keepMove: 'Nothing else changes: the same move, the same fee.',
    wait: 'If you wait instead, the payment can leave by itself once the hold ends. The hold has no fixed end.',
    waitOwn: 'If you wait instead, the withdrawal can leave by itself once the hold ends. The hold has no fixed end.',
    waitMove: 'If you wait instead, it can move by itself once the hold ends, while this page stays open. The hold has no fixed end.',
    titleMove: 'Move it now, before the hold ends?',
    sentenceLabelMove: 'To move it now, tick the box next to this sentence:',
    sentenceGlossOwn: 'In this sentence, "this payment" is this withdrawal.',
    sentenceGlossMove: 'In this sentence, "this payment" is this move.',
    confirmMove: 'Move it now',
    cancelOwn: 'Keep it held',
    cancelMove: 'Keep it held',
    waitAfterRequest: 'Waiting will not help for this request. The other way is to pay from money added before a request reaches you.',
    sentenceLabel: 'To send now, tick the box next to this sentence:',
    sentenceGloss: '',
    tickFirst: 'Tick the box first.',
    record: 'Your choice is noted on this device only, with its time. It is not sent anywhere.',
    confirm: 'Send now',
    cancel: 'Keep it held',
    cancelAfterRequest: 'Do not send',
  },
  own: {
    held: 'This withdrawal to your own wallet waits for other wallets, {minutes} minutes at most, then leaves. Nothing was sent yet.',
    heldLinked: 'This payment goes to an address you paid before, or one that funded your deposit wallet. It waits for other wallets, {minutes} minutes at most, then leaves. Nothing was sent yet.',
    exempt: 'This goes back to the wallet this money was added from. The chain already shows that wallet on your deposit, so this withdrawal is not held: it waits {minutes} minutes at most, then leaves. Nothing was sent yet.',
  },
  move: {
    waiting: 'It moves by itself once the hold ends, while this page stays open.',
    nowButton: 'Move it now',
    stop: 'Stop the move',
  },
  pair: {
    held: 'Money you added to your Styx balance is still held, so this payment into your {name} balance is held.',
    deposit: 'This adds money and pays right after. The payment only leaves if you choose "Send now", and whoever you pay on {name} may then match it to your deposit. To pay privately on {name}, the money must already be in your Styx balance, past its hold, before you start a payment here.',
  },
  frame: {
    held: 'Held: money added to this balance is not ready yet.',
    heldLong: 'Money added to this balance is still held, so this payment is held. Open it on styx.cash to wait, or to send it now.',
    heldWithdraw: 'Money added to this balance is still held, so this withdrawal is held. It cannot leave from here before the hold ends.',
    open: 'Open on styx.cash',
  },
  errors: {
    held: 'this payment is held: money added to your balance is not ready yet',
  },
};

export const holdFr: typeof holdEn = {
  add: {
    tab: 'Ajouter de l’argent',
    title: 'Ajoutez de l’argent à l’avance',
    lead: 'Un paiement fait avec de l’argent dont l’attente est terminée part tout de suite. L’attente d’un gros paiement peut durer bien plus longtemps que celle d’un petit.',
    how: 'L’argent que vous venez d’ajouter est retenu avant de pouvoir quitter votre solde, que ce soit pour payer quelqu’un ou pour aller vers un autre de vos wallets. Styx attend qu’un nombre secret d’autres wallets ({of} au plus) aient ajouté de l’argent et qu’un temps secret se soit écoulé. Il devient ainsi plus difficile de relier ce qui sort à votre dépôt.',
    length: 'L’attente n’a pas de fin fixe. Avec peu de trafic, elle peut durer des jours ou des semaines. Aucune date n’est affichée : une date révélerait le secret.',
    forceShort: 'Vous pouvez toujours envoyer tout de suite.',
    reHoldReady: 'Vous avez de l’argent prêt à payer maintenant. Si vous en ajoutez, tout votre solde est de nouveau retenu, y compris la partie prête.',
    reHoldHeld: 'Votre solde est retenu en ce moment. L’argent que vous ajoutez maintenant commence sa propre attente, et tout votre solde attend la fin de la dernière.',
    whole: 'À chaque ajout d’argent, tout votre solde est de nouveau retenu, argent plus ancien compris.',
    force: 'Si vous envoyez tout de suite, l’app vous demande de confirmer que le destinataire pourrait relier ce paiement à votre dépôt.',
    request: 'L’argent ajouté après que cet appareil a vu une demande de paiement n’est jamais prêt pour cette demande. C’est pourquoi l’ajout d’argent vient en premier. Styx ne connaît que les demandes qui lui ont été montrées sur cet appareil : une demande vue ailleurs, ou renvoyée par le destinataire sous une autre forme, n’est pas couverte.',
    ownExit: 'Reprendre de l’argent vers votre propre wallet est retenu de la même façon. Pour le reprendre plus tôt, il faut envoyer tout de suite, et quiconque lit la chaîne pourrait alors relier le retrait à votre dépôt. N’ajoutez que de l’argent que vous pouvez laisser ici un moment.',
    ownExitBack: 'Une exception : l’argent déposé directement depuis un wallet peut revenir vers ce même wallet sans attente, car la chaîne montre déjà ce wallet sur le dépôt. Il attend alors {minutes} minutes au plus. Un dépôt fait par une adresse à usage unique n’est pas dans ce cas : reprendre son argent vers votre wallet est retenu.',
    paidBefore: 'Une adresse que vous avez déjà payée n’est pas votre propre wallet : un paiement vers elle est retenu comme un autre.',
    more: 'Comment fonctionne l’attente',
    emptyHint: 'Votre solde privé est vide. Commencez ici.',
    goSend: 'J’ai un solde : envoyer un paiement',
    button: 'Ajouter de l’argent',
    doneTitle: 'Argent ajouté',
    publicLine: 'Un ajout d’argent est public : chaque dépôt montre son montant, son heure et le wallet qui l’a payé. Ce qu’il est fait pour ne pas montrer, c’est quel paiement ultérieur il finance.',
  },
  line: {
    held: 'Retenu. L’argent ajouté à ce solde n’est pas encore prêt : les paiements et les retraits attendent.',
    heldOld: 'Retenu. Pour cet argent, la partie « temps » de l’attente est terminée. Ce qui le retient maintenant, c’est le montant : trop peu d’autres wallets capables de payer ce montant ont ajouté de l’argent jusqu’ici.',
    count: 'Autres wallets ayant ajouté de l’argent depuis votre ajout : {n} sur {of} au plus. L’attente prend fin à un nombre secret d’entre eux et après un temps secret.',
    amountPayment: 'Pour ce paiement, le compte est celui des wallets qui pourraient payer ce montant. Peu de wallets peuvent payer un gros montant : un gros paiement peut donc être retenu bien plus longtemps qu’un petit.',
    amountSummed: 'Ce solde a déjà envoyé de l’argent à cette adresse. Le compte est celui des wallets qui pourraient payer le total, ce qui a déjà été envoyé plus ce paiement : n’importe qui peut additionner ce qu’une adresse a reçu. Peu de wallets peuvent payer un gros total : il peut donc être retenu bien plus longtemps qu’un petit paiement.',
    partsAlone: 'Pour un paiement vers une demande ou par un lien, Styx ne peut pas additionner ce qu’un même destinataire a reçu de vous. Un paiement fait en plusieurs fois est compté fois par fois, et un destinataire qui additionne voit le total.',
    amountBalance: 'Ce compte est celui d’un petit paiement. Pour un paiement plus gros, seuls comptent les wallets qui pourraient payer son montant : son compte peut donc être plus bas.',
    secret: 'Aucune date de fin n’est affichée : une date révélerait le secret.',
    notPeople: 'Une seule personne peut posséder plusieurs de ces wallets. Ce compte n’est pas un nombre de personnes.',
    share: 'Ne partagez pas ce compte, ni une capture d’écran qui le montre. Avec le compte et l’heure, le destinataire pourrait retrouver votre dépôt.',
    afterRequest: 'Vous avez ajouté de l’argent après la demande de ce paiement. Attendre ne le rendra pas prêt pour cette demande : le destinataire sait quand il l’a faite.',
    afterRequestWays: 'Vous pouvez l’envoyer maintenant en acceptant que le destinataire puisse le relier à votre dépôt, ou payer une autre fois avec de l’argent ajouté avant qu’une demande vous parvienne.',
    details: 'Afficher le compte et ce qu’il veut dire',
  },
  send: {
    heldTitle: 'Ce paiement est retenu',
    heldTitleOwn: 'Ce retrait est retenu',
    waitButton: 'Laisser en attente',
    waitNote: 'Il part une fois l’attente terminée et Styx ouvert sur cet appareil. Vous pouvez fermer cette page : il reprend quand vous ouvrez Styx ici. Vous pouvez l’annuler jusqu’à son départ.',
    nowButton: 'Envoyer maintenant',
    forcedReady: 'Envoi en cours. Le destinataire pourrait relier ce paiement à votre dépôt.',
    forcedStop: 'Arrêter',
    forcedChosen: 'Vous avez choisi d’envoyer maintenant. Le destinataire pourrait relier ce paiement à votre dépôt.',
    forcedUndo: 'Revenir à l’attente',
    forcedReadyOwn: 'Envoi en cours. Quiconque lit la chaîne pourrait relier ce retrait à votre dépôt.',
    forcedChosenOwn: 'Vous avez choisi d’envoyer maintenant. Quiconque lit la chaîne pourrait relier ce retrait à votre dépôt.',
    oneGo: 'Ceci ajoute d’abord de l’argent. L’argent tout juste ajouté est retenu : le paiement attend donc la fin de l’attente, sauf si vous choisissez de l’envoyer maintenant.',
    oneGoRequest: 'Cet argent arrive après la demande : il n’est jamais prêt pour cette demande, et attendre n’aidera pas. Si vous l’envoyez maintenant, le destinataire pourrait le relier à votre dépôt. Pour payer une demande en privé, l’argent doit être dans votre solde avant que vous ouvriez la demande.',
    shortRequest: 'Il manque {missing} SOL. Ceci ajoute {deposit} SOL depuis votre wallet (public, une signature). Le paiement reste ensuite retenu jusqu’à ce que vous choisissiez « Envoyer maintenant ».',
    buttonRequest: 'Ajouter l’argent et retenir le paiement',
    waiting: 'Programmé et retenu. Il part de lui-même à la fin de l’attente.',
    waitingAfterRequest: 'Retenu, et attendre n’aidera pas : l’argent a été ajouté après cette demande.',
    partsHeld: 'Tant que cet argent est retenu, le retrait en parts standard n’est pas proposé : il ne peut pas partir avant la fin de l’attente. Vous pouvez confirmer le montant exact, puis attendre ou l’envoyer maintenant.',
  },
  force: {
    title: 'Envoyer maintenant, avant la fin de l’attente ?',
    titleAfterRequest: 'Envoyer ce paiement maintenant ?',
    giveUp: 'L’argent que vous avez ajouté est encore retenu. Si ce paiement part maintenant, le destinataire pourrait le relier à votre dépôt par son heure et son montant. Votre dépôt est public et montre le wallet d’où il vient : le destinataire pourrait donc apprendre de quel wallet vient son paiement.',
    giveUpOwn: 'L’argent que vous avez ajouté est encore retenu. Si ce retrait part maintenant, quiconque lit la chaîne pourrait le relier à votre dépôt par son heure et son montant. Les deux sont publics : le wallet vers lequel vous retirez pourrait donc être rattaché au wallet d’où vient votre dépôt.',
    giveUpOld: 'Pour cet argent, la partie « temps » de l’attente est terminée ; ce qui retient ce paiement, c’est son montant. S’il part maintenant, le destinataire voit un montant que peu d’autres wallets auraient pu payer. Cela réduit le nombre de wallets qui ont pu l’envoyer, et pourrait désigner votre dépôt et le wallet d’où il vient.',
    giveUpOwnOld: 'Pour cet argent, la partie « temps » de l’attente est terminée ; ce qui retient ce retrait, c’est son montant. S’il part maintenant, quiconque lit la chaîne voit un montant que peu d’autres wallets auraient pu payer. Cela réduit le nombre de wallets d’où il peut venir, et pourrait rattacher le wallet vers lequel vous retirez au wallet d’où vient votre dépôt.',
    giveUpMove: 'L’argent ajouté à l’autre solde est encore retenu. S’il se déplace maintenant, quiconque lit la chaîne pourrait relier ce déplacement à ce dépôt par son heure. Un paiement fait peu après depuis le solde ouvert ici pourrait alors être plus facilement rattaché à ce dépôt.',
    exitWait: 'Après votre confirmation, il peut encore attendre jusqu’à {minutes} minutes avant de partir. Vous pouvez l’arrêter pendant ce temps.',
    keep: 'Rien d’autre ne change : le même paiement, les mêmes frais.',
    keepOwn: 'Rien d’autre ne change : le même retrait, les mêmes frais.',
    keepMove: 'Rien d’autre ne change : le même déplacement, les mêmes frais.',
    wait: 'Si vous attendez, le paiement peut partir de lui-même à la fin de l’attente. L’attente n’a pas de fin fixe.',
    waitOwn: 'Si vous attendez, le retrait peut partir de lui-même à la fin de l’attente. L’attente n’a pas de fin fixe.',
    waitMove: 'Si vous attendez, il peut se déplacer de lui-même à la fin de l’attente, tant que cette page reste ouverte. L’attente n’a pas de fin fixe.',
    titleMove: 'Le déplacer maintenant, avant la fin de l’attente ?',
    sentenceLabelMove: 'Pour le déplacer maintenant, cochez la case devant cette phrase :',
    sentenceGlossOwn: 'En français : envoyer maintenant : ce retrait peut être relié à l’argent que j’ai ajouté.',
    sentenceGlossMove: 'En français : déplacer maintenant : ce déplacement peut être relié à l’argent que j’ai ajouté.',
    confirmMove: 'Le déplacer maintenant',
    cancelOwn: 'Garder le retrait retenu',
    cancelMove: 'Garder le déplacement retenu',
    waitAfterRequest: 'Attendre n’aidera pas pour cette demande. L’autre solution : payer avec de l’argent ajouté avant qu’une demande vous parvienne.',
    sentenceLabel: 'Pour envoyer maintenant, cochez la case devant cette phrase :',
    sentenceGloss: 'En français : envoyer maintenant : ce paiement peut être relié à l’argent que j’ai ajouté.',
    tickFirst: 'Cochez d’abord la case.',
    record: 'Votre choix est noté sur cet appareil seulement, avec son heure. Il n’est envoyé nulle part.',
    confirm: 'Envoyer maintenant',
    cancel: 'Garder le paiement retenu',
    cancelAfterRequest: 'Ne pas envoyer',
  },
  own: {
    held: 'Ce retrait vers votre propre wallet attend d’autres wallets, {minutes} minutes au plus, puis part. Rien n’a encore été envoyé.',
    heldLinked: 'Ce paiement va vers une adresse que vous avez déjà payée, ou qui a financé votre wallet de dépôt. Il attend d’autres wallets, {minutes} minutes au plus, puis part. Rien n’a encore été envoyé.',
    exempt: 'Ce retrait revient vers le wallet d’où cet argent a été ajouté. La chaîne montre déjà ce wallet sur votre dépôt : ce retrait n’est donc pas retenu. Il attend {minutes} minutes au plus, puis part. Rien n’a encore été envoyé.',
  },
  move: {
    waiting: 'Il se déplace de lui-même à la fin de l’attente, tant que cette page reste ouverte.',
    nowButton: 'Le déplacer maintenant',
    stop: 'Arrêter le déplacement',
  },
  pair: {
    held: 'L’argent ajouté à votre solde Styx est encore retenu : ce paiement vers votre solde {name} l’est donc aussi.',
    deposit: 'Ceci ajoute de l’argent et paie juste après. Le paiement ne part que si vous choisissez « Envoyer maintenant », et la personne que vous payez sur {name} pourrait alors le relier à votre dépôt. Pour payer en privé sur {name}, l’argent doit déjà être dans votre solde Styx, attente terminée, avant de commencer un paiement ici.',
  },
  frame: {
    held: 'Retenu : l’argent ajouté à ce solde n’est pas encore prêt.',
    heldLong: 'L’argent ajouté à ce solde est encore retenu, ce paiement aussi. Ouvrez-le sur styx.cash pour attendre, ou pour l’envoyer maintenant.',
    heldWithdraw: 'L’argent ajouté à ce solde est encore retenu, ce retrait aussi. Il ne peut pas partir d’ici avant la fin de l’attente.',
    open: 'Ouvrir sur styx.cash',
  },
  errors: {
    held: 'ce paiement est retenu : l’argent ajouté à votre solde n’est pas encore prêt',
  },
};
