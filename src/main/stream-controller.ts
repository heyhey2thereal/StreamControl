/**
 * Passerelle entre l'interface, le registre des adresses et MediaMTX.
 *
 * Elle centralise tout ce que le rendu ne doit pas connaitre : ports, chemins,
 * construction des URL, persistance des adresses, interrogation de l'etat reel
 * et ouverture de la fenetre de lecture.
 *
 * MediaMTX est le seul serveur de flux. Quand il ne tourne pas, aucune adresse
 * n'est joignable : les URL sont alors signalees comme indisponibles plutot que
 * d'etre affichees comme si elles fonctionnaient.
 */
import { BrowserWindow, session } from 'electron';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  EndpointUrls,
  IngestProtocol,
  ReplayResult,
  ReplayState,
  StreamEndpoint,
  StreamEndpointView,
  StreamMutationResult,
  StreamStatus,
} from '../shared/types';
import type { Logger } from './logger';
import { describePublisher, type MediamtxManager, type MediamtxPathState } from './mediamtx-manager';
import { buildPathOptions, resolveRecordingDir } from './recording';
import { replayPathOptions, saveReplay, buildReplay, buildBufferClip, replayState, clearReplayBuffer, replayBufferDir, type SaveReplayOptions, type ReplayBuild, type ReplayClip } from './replay';
import { CaptureManager } from './capture';
import type { NetworkInfo } from '../shared/types';
import type { SettingsStore } from './settings';
import { StreamRegistry, normalizePath } from './stream-registry';

export interface StreamControllerOptions {
  logger: Logger;
  settings: SettingsStore;
  registry: StreamRegistry;
  mediamtx: MediamtxManager;
  /** Retourne les IPv4 locales, pour construire les URL. */
  getNetwork: () => NetworkInfo;
  /** Port du serveur de pages, tel qu'il ecoute vraiment. */
  getWebPagesPort: () => number;
  appVersion: string;
}

/**
 * Nom de la session isolee des fenetres de lecture.
 * Elle sert a desactiver le proxy : un antivirus ou un pare-feu qui intercepte
 * le trafic local provoque ERR_NETWORK_ACCESS_DENIED sur une adresse du reseau.
 */
const VIEWER_PARTITION = 'persist:streamcontrol-viewer';

/** Fenetre de lecture integree. */
const VIEWER_WINDOW_OPTIONS = {
  width: 1100,
  height: 720,
  minWidth: 640,
  minHeight: 420,
  backgroundColor: '#06090d',
  autoHideMenuBar: true,
} as const;

/** Intervalle d'interrogation de l'API MediaMTX. */
const LIVE_POLL_INTERVAL_MS = 1500;

/**
 * Nombre maximal d'extraits assembles en meme temps.
 *
 * Un extrait relit le tampon sur le disque. Les laisser tous partir pendant un
 * direct a quatre flux ralentissait MediaMTX, donc la diffusion. Deux a la
 * fois suffisent : un extrait s'assemble en moins d'une seconde.
 */
const MAX_CONCURRENT_ASSEMBLIES = 2;

/**
 * Duree de validite du cache de duree de replay, en millisecondes.
 *
 * La boucle d'interrogation le rafraichit toutes les 1,5 s. On accepte donc une
 * valeur de moins de 5 s : assez fraiche pour une barre qui grandit, et cela
 * evite que l'interface du poste et le panneau distant (chacun toutes les 2 s)
 * ne relisent le disque a chaque appel.
 */
const REPLAY_CACHE_FRESH_MS = 5000;

/**
 * Page affichee quand la fenetre de lecture ne peut pas charger le flux.
 * Elle explique la cause probable et comment la lever, plutot que de laisser
 * une page d'erreur du navigateur.
 */
function renderViewerError(name: string, url: string, detail: string): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>Lecture impossible</title>
<style>
  body { margin:0; background:#0d0f11; color:#e9ecef; font:13px/1.6 "Segoe UI",system-ui,sans-serif; }
  .wrap { max-width:640px; margin:0 auto; padding:48px 24px; }
  h1 { font-size:16px; margin:0 0 6px; }
  .sub { color:#6e767e; font-size:12px; margin-bottom:22px; }
  code { font-family:Consolas,monospace; color:#4ea8de; word-break:break-all; }
  ol { padding-left:20px; color:#a8b0b8; }
  li { margin-bottom:8px; }
  .detail { margin-top:22px; padding:10px 12px; border:1px solid #24272c; border-radius:4px;
            background:#121417; color:#6e767e; font-family:Consolas,monospace; font-size:11px; }
</style></head>
<body><div class="wrap">
  <h1>Lecture impossible</h1>
  <div class="sub">Flux « ${escapeHtml(name)} »</div>
  <p>La fenetre n'a pas pu charger <code>${escapeHtml(url)}</code>.</p>
  <ol>
    <li>Verifiez que MediaMTX est demarre : l'onglet Services indique son etat.</li>
    <li>Verifiez qu'une source publie bien sur cette adresse : l'etat doit
        afficher « En direct » dans l'onglet Flux.</li>
    <li>Si un antivirus ou un pare-feu est actif, autorisez StreamControl sur
        les reseaux prives.</li>
  </ol>
  <div class="detail">${escapeHtml(detail)}</div>
</div></body></html>`;
}

/** Echappe le texte insere dans le HTML. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class StreamController extends EventEmitter {
  private readonly logger: Logger;
  private readonly settings: SettingsStore;
  private readonly registry: StreamRegistry;
  private readonly mediamtx: MediamtxManager;
  private readonly getNetwork: () => NetworkInfo;
  private readonly appVersion: string;
  /** Fournisseur du port de pages, ajustable apres construction. */
  private getWebPagesPort: () => number;
  /** Fenetres de lecture ouvertes, indexees par identifiant d'adresse. */
  private readonly viewerWindows = new Map<string, BrowserWindow>();
  private pollTimer: NodeJS.Timeout | null = null;
  /** Chemins inconnus deja signales, pour ne pas remplir le journal. */
  private readonly reportedUnknown = new Set<string>();
  /** Chemins actuellement publies, pour detecter les connexions. */
  private readonly connected = new Set<string>();
  /**
   * Instant (ms) de la derniere deconnexion, par chemin.
   *
   * Sert a purger le tampon a la reprise : les segments ecrits AVANT cette
   * deconnexion appartiennent a la publication precedente, et MediaMTX ne les
   * efface qu'apres `recordDeleteAfter`. Les prendre pour la publication
   * courante gonflait la duree annoncee (31 s reels annonces comme 59 s).
   *
   * On retient l'instant de la DECONNEXION, et non de la reprise : le premier
   * segment de la nouvelle publication peut etre ecrit avant que le cycle
   * d'interrogation ne constate la reprise, et serait alors efface a tort.
   */
  private readonly disconnectedAt = new Map<string, number>();
  /**
   * Instant des dernieres reprises de publication, par chemin.
   *
   * Sert a reperer une camera qui se reconnecte en boucle. On ne garde que les
   * reprises de la derniere minute : au-dela, c'est une connexion normale.
   */
  private readonly reconnections = new Map<string, number[]>();
  /**
   * Derniere adresse de source vue sur un chemin, et deja signalee ou non.
   *
   * MediaMTX n'accepte qu'un publieur par chemin : quand une seconde source
   * arrive, il EJECTE la premiere (« closing existing publisher ») et garde la
   * nouvelle. Deux cameras sur la meme adresse se remplacent donc en boucle, et
   * l'image saute sans arret. On reperera ce va-et-vient en regardant si
   * l'adresse de la source change souvent sur un meme chemin.
   */
  private readonly lastSourceAddr = new Map<string, { addr: string; changes: number; flagged: boolean }>();
  /**
   * Instant (ms) ou la publication COURANTE a commence, par identifiant de flux.
   *
   * Sert a ignorer, sans rien supprimer, les segments d'une publication
   * precedente que MediaMTX n'a pas encore purges. Sans cela, la duree annoncee
   * cumulait les deux sessions : le panneau distant promettait 17 s quand le
   * disque n'en contenait que 2, et l'extrait etait refuse.
   */
  private readonly publishedSince = new Map<string, number>();
  /**
   * Capture des flux quand le replay occupe le reglage `record` de MediaMTX.
   * Voir capture.ts : c'est ce qui permet d'enregistrer ET de garder un tampon.
   */
  private readonly capture: CaptureManager;
  /**
   * Duree de replay memorisee par flux, en secondes.
   *
   * Cache alimente par la boucle d'interrogation : les variables de macro
   * (`{flux_memoire_replay}`) doivent etre resolues de facon synchrone, alors
   * que la lecture du tampon est une operation de disque.
   */
  private readonly replaySecondsCache = new Map<string, number>();
  /** Instant du dernier calcul du cache, pour savoir s'il est encore frais. */
  private readonly replaySecondsAt = new Map<string, number>();
  /**
   * Assemblage de replays en cours.
   *
   * Un extrait relit le tampon sur le disque. En laisser plusieurs partir en
   * meme temps pendant le direct (quatre appareils, ou quatre angles demandes
   * d'un coup) ralentissait MediaMTX, donc la diffusion elle-meme. On en
   * limite le nombre ; les autres attendent leur tour.
   */
  private readonly assemblies = new Set<Promise<unknown>>();

  constructor(options: StreamControllerOptions) {
    super();
    this.setMaxListeners(50);
    this.logger = options.logger;
    this.settings = options.settings;
    this.registry = options.registry;
    this.mediamtx = options.mediamtx;
    this.getNetwork = options.getNetwork;
    this.appVersion = options.appVersion;
    this.getWebPagesPort = options.getWebPagesPort;
    this.capture = new CaptureManager(
      options.logger,
      () => this.settings.get().replay.path,
      () => resolveRecordingDir(this.settings.get().recording.path),
    );
    this.capture.on('changed', () => this.broadcastStreams());

    // Toute evolution du registre est repercutee dans l'interface.
    this.registry.on('changed', () => {
      this.broadcastStreams();
      this.persist();
    });
    this.registry.on('status', () => this.broadcastStreams());

    // MediaMTX change d'etat : on interroge tout de suite l'API pour que
    // l'interface n'attende pas le prochain cycle.
    this.mediamtx.on('status', () => {
      void this.refreshLiveStatus();
    });
  }

  /** Recharge les adresses sauvegardees. */
  async initialize(): Promise<void> {
    const current = this.settings.get();
    this.registry.hydrate(current.streams as StreamEndpoint[]);

    // Aucune adresse : on en cree une par defaut pour que l'application soit
    // immediatement utilisable.
    if (this.registry.list().length === 0) {
      this.registry.create({ name: 'Flux principal', path: 'live', protocol: 'rtmp', source: 'Camera' });
      this.logger.info('streams', 'Adresse par defaut "live" creee.');
    }

    // Les tampons de replay des flux supprimes restaient sur le disque et
    // gonflaient le stockage. On les efface au demarrage, quand on connait la
    // liste reelle des adresses.
    void this.pruneOrphanReplayBuffers();

    // Les segments d'une session precedente sont perimes : ils fausseraient la
    // duree annoncee pour la premiere publication. MediaMTX n'a pas encore
    // demarre, on repart donc d'un tampon vide.
    if (current.replay.enabled) await this.clearAllReplayBuffers();

    this.startPolling();
  }

  /**
   * Vide le tampon de replay de TOUTES les adresses.
   *
   * Au demarrage de l'application, les segments laisses par la session
   * precedente ne correspondent plus a aucun direct : les compter donnerait une
   * memoire fantome. On repart d'un tampon vide.
   */
  private async clearAllReplayBuffers(): Promise<void> {
    try {
      const settings = this.settings.get();
      for (const endpoint of this.registry.list()) {
        await clearReplayBuffer(settings.replay.path, endpoint.path);
      }
    } catch {
      // Dossier absent, ou illisible : sans consequence au demarrage.
    }
  }

  /**
   * Supprime les dossiers de tampon des flux qui n'existent plus.
   *
   * Un flux supprime, ou renomme, laissait son dossier de segments : ils
   * s'accumulaient sur le disque sans jamais servir.
   */
  private async pruneOrphanReplayBuffers(): Promise<void> {
    try {
      const settings = this.settings.get();
      const root = replayBufferDir(settings.replay.path);
      const known = new Set(this.registry.list().map((endpoint) => endpoint.path));
      const entries = await fs.readdir(root, { withFileTypes: true });
      let removed = 0;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        // Un chemin de flux peut contenir une barre oblique (`studio/cam1`) :
        // MediaMTX cree alors des dossiers imbriques. On conserve donc un
        // dossier s'il EST une adresse connue, ou s'il est le PARENT d'une
        // adresse connue (sinon on supprimerait le dossier `studio`).
        const isKnown =
          known.has(entry.name) ||
          [...known].some((streamPath) => streamPath.startsWith(`${entry.name}/`));
        if (isKnown) continue;
        await fs.rm(path.join(root, entry.name), { recursive: true, force: true });
        removed += 1;
      }
      if (removed > 0) this.logger.info('replay', `${removed} tampon(s) de flux supprime(s) nettoye(s).`);
    } catch {
      // Dossier absent, ou illisible : sans consequence au demarrage.
    }
  }

  /** Interroge l'API MediaMTX regulierement pour connaitre l'etat reel. */
  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => void this.refreshLiveStatus(), LIVE_POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
    void this.refreshLiveStatus();
  }

  /**
   * Lit l'etat des flux dans MediaMTX et met a jour le registre.
   *
   * MediaMTX accepte la publication sur n'importe quel chemin : une camera mal
   * configuree publie donc sur une adresse qui n'existe pas dans l'interface.
   * On le signale clairement, sinon l'utilisateur voit sa camera publier et
   * aucune image apparaitre, sans comprendre pourquoi.
   */
  async refreshLiveStatus(): Promise<void> {
    const paths = await this.mediamtx.fetchPaths();

    // `null` signifie « on n'a pas pu lire l'API », et non « aucun flux ».
    // Confondre les deux faisait passer tous les flux hors ligne un instant a
    // chaque hoquet de l'API, puis revenir : l'interface annoncait alors que
    // deux flux ne recevaient rien, avant de se corriger. On ne conclut donc
    // rien quand MediaMTX tourne encore.
    if (paths === null) {
      if (this.mediamtx.isRunning) return;
      // MediaMTX est vraiment arrete : aucun flux ne peut publier.
      for (const endpoint of this.registry.list()) {
        this.registry.applyLiveState(endpoint.id, {
          online: false,
          bytesReceived: 0,
          hasAudio: false,
          viewers: 0,
          recording: false,
          recordingPath: undefined,
        });
      }
      this.reportConnections([]);
      this.emit('streams-refresh');
      return;
    }

    const byName = new Map(paths.map((entry) => [entry.name, entry]));

    for (const endpoint of this.registry.list()) {
      const live = byName.get(endpoint.path);
      this.registry.applyLiveState(endpoint.id, {
        online: live?.online === true,
        bytesReceived: live?.bytesReceived ?? 0,
        width: live?.width,
        height: live?.height,
        hasAudio: (live?.tracks ?? []).some((track) => /aac|audio|opus|mp3/i.test(track)),
        viewers: live?.readers ?? 0,
        publisher: live?.remoteAddr,
        // Avec le replay actif, c'est la capture qui dit si l'enregistrement
        // tourne : le reglage MediaMTX sert alors au tampon, pas a la capture.
        recording: this.settings.get().replay.enabled
          ? this.capture.isCapturing(endpoint.id)
          : live?.recording === true,
        // Le fichier reellement en cours d'ecriture : celui de la capture quand
        // elle tourne, sinon celui de MediaMTX. Sans cela, l'interface affichait
        // un ancien enregistrement des que le replay etait actif.
        recordingPath: this.settings.get().replay.enabled
          ? this.capture.currentFile(endpoint.id)
          : live?.recordingPath,
        // Conflit d'adresse : plusieurs sources sur le meme chemin. On le
        // remonte pour que l'interface le signale, au lieu de laisser
        // l'operateur croire a une panne de camera.
        sourceCount: live?.publisherCount ?? 0,
        sourceAddrs: live?.publisherAddrs ?? [],
      });
    }

    this.reportConnections(paths);

    // Va-et-vient de sources sur une meme adresse : deux cameras reglees sur
    // le meme chemin se remplacent en boucle (MediaMTX ejecte la precedente).
    for (const endpoint of this.registry.list()) {
      const live = byName.get(endpoint.path);
      if (live) this.noteSourceChange(endpoint.path, endpoint.name, live.remoteAddr);
    }
    this.reportUnknownPublishers(paths);
    // Le cache des durees de replay suit le direct. Il est desormais bon
    // marche (la duree d'un segment clos est gardee), donc on le rafraichit a
    // CHAQUE cycle : le panneau distant et les variables de macro voient une
    // duree a jour, au lieu d'une valeur vieille de plusieurs secondes.
    if (this.settings.get().replay.enabled) {
      void this.refreshReplaySeconds();
    }
    this.emit('streams-refresh');
  }

  /**
   * Met a jour le cache des durees de replay, pour chaque flux publie.
   *
   * On ne lit le tampon que des flux EN DIRECT : un flux arrete n'a pas de
   * memoire utile, et lire son dossier a chaque cycle serait inutile.
   *
   * Les flux sont traites EN PARALLELE : en serie, quatre flux de 30 segments
   * faisaient attendre le cycle complet, et le panneau distant — qui interroge
   * l'etat toutes les 2 s — recevait des durees de plus en plus en retard.
   */
  private async refreshReplaySeconds(): Promise<void> {
    const settings = this.settings.get();
    await Promise.all(
      this.registry.list().map(async (endpoint) => {
        if (!this.registry.getStatus(endpoint.id).publishing) {
          this.replaySecondsCache.set(endpoint.id, 0);
          return;
        }
        try {
          const state = await replayState(settings.replay.path, endpoint.path, settings.replay.minimumSeconds, this.publishedSince.get(endpoint.id));
          this.replaySecondsCache.set(endpoint.id, state.availableSeconds);
          this.replaySecondsAt.set(endpoint.id, Date.now());
        } catch {
          // Tampon momentanement illisible : on garde la derniere valeur connue.
        }
      }),
    );
  }

  /** Duree de replay memorisee pour un flux, en secondes (lecture synchrone). */
  replaySecondsFor(id: string): number {
    return this.replaySecondsCache.get(id) ?? 0;
  }

  /**
   * Annonce chaque appareil qui se connecte, et son depart.
   *
   * L'utilisateur veut savoir tout de suite si sa camera a bien ete reconnue.
   * On compare l'etat precedent et l'etat courant, et on ne parle qu'au
   * changement : l'interrogation periodique ne doit pas repeter le message.
   */
  private reportConnections(paths: MediamtxPathState[]): void {
    const addresses = new Map(this.registry.list().map((entry) => [entry.path, entry]));

    for (const entry of paths) {
      const endpoint = addresses.get(entry.name);
      if (!endpoint) continue;

      const connected = entry.online;
      const wasConnected = this.connected.has(entry.name);
      if (connected === wasConnected) continue;

      if (connected) {
        this.connected.add(entry.name);
        // Detection des reconnexions en rafale. Une camera qui se connecte et
        // se deconnecte sans arret (le cas constate avec trois telephones) ne
        // doit pas passer inapercue : on compte les reprises sur une fenetre
        // courte, et on explique les causes probables au lieu de laisser
        // l'operateur croire a une panne materielle.
        this.noteReconnection(entry.name, endpoint.name);
        // Une NOUVELLE publication commence : seule sa memoire doit compter.
        // MediaMTX ne purge les segments de la precedente qu'apres
        // `recordDeleteAfter` ; ils gonflaient la duree annoncee (un flux
        // publie depuis 31 s annoncait 59 s). On les IGNORE a la lecture, sans
        // les supprimer : effacer un fichier que MediaMTX vient d'ouvrir pour
        // la publication courante ferait perdre de vraies secondes.
        const since =
          this.disconnectedAt.get(entry.name) ??
          this.publishedSince.get(endpoint.id) ??
          Date.now();
        this.publishedSince.set(endpoint.id, since);
        if (this.settings.get().replay.enabled) {
          // La duree memorisee repart de zero : la valeur en cache decrivait la
          // publication precedente, et l'interface l'affichait encore un
          // instant apres la reprise.
          this.replaySecondsCache.set(endpoint.id, 0);
          this.replaySecondsAt.delete(endpoint.id);
        }
        this.disconnectedAt.delete(entry.name);
        const who = describePublisher(entry.userAgent);
        const where = entry.remoteAddr ? ` (${entry.remoteAddr.split(':')[0]})` : '';
        const dimensions =
          entry.width && entry.height ? `, image ${entry.width}x${entry.height}` : '';
        this.logger.info(
          'streams',
          `${who} est connecte sur "${endpoint.name}"${where}${dimensions}.`,
        );
        this.emit('device-connected', {
          path: endpoint.path,
          name: endpoint.name,
          device: who,
          address: entry.remoteAddr,
          width: entry.width,
          height: entry.height,
        });
      } else {
        this.connected.delete(entry.name);
        // On retient l'instant de la deconnexion : il borne la publication
        // precedente, dont les segments seront purges a la reprise.
        this.disconnectedAt.set(entry.name, Date.now());
        const who = describePublisher(entry.userAgent);
        this.logger.info('streams', `${who} s'est deconnecte de "${endpoint.name}".`);
        this.emit('device-disconnected', { path: endpoint.path, name: endpoint.name, device: who });
      }
    }
  }

  /**
   * Repere les sources qui se remplacent sur un meme chemin.
   *
   * MediaMTX n'accepte qu'UN publieur par adresse : a l'arrivee d'une seconde
   * source, il ejecte la premiere. Deux cameras (ou deux telephones) reglees
   * sur la meme adresse se remplacent donc sans arret, et l'image saute en
   * permanence. Un seul changement d'adresse de source pendant la publication
   * suffit a le prouver, puisque MediaMTX n'admet qu'un publieur.
   */
  private noteSourceChange(streamPath: string, streamName: string, addr: string | undefined): void {
    if (!addr) return;
    const previous = this.lastSourceAddr.get(streamPath);
    if (!previous) {
      this.lastSourceAddr.set(streamPath, { addr, changes: 0, flagged: false });
      return;
    }
    if (previous.addr === addr) return;

    const changes = previous.changes + 1;
    // UN changement d'adresse de source pendant une meme publication suffit :
    // MediaMTX n'accepte qu'un publieur par chemin, donc la seule facon dont
    // l'adresse change est qu'une AUTRE source ait pris la place (la premiere
    // est ejectee). Attendre davantage laisserait l'operateur devant une image
    // qui saute sans explication.
    this.lastSourceAddr.set(streamPath, { addr, changes, flagged: true });

    if (!previous.flagged) {
      this.logger.warn(
        'streams',
        `La source de "/${streamPath}" a change en cours de publication ` +
          `(${previous.addr} puis ${addr}). MediaMTX n'accepte qu'une source par adresse : ` +
          `une AUTRE source publie donc sur la meme adresse, et les deux se remplacent sans ` +
          `arret (image qui saute, deconnexions en chaine). Donnez une adresse DIFFERENTE ` +
          `a chaque camera (onglet Flux), puis republiez.`,
      );
    }
  }

  /**
   * Signale une camera qui se reconnecte sans arret.
   *
   * Trois telephones en RTMP qui « se deconnectent a la suite » ont une cause
   * bien plus souvent logicielle que materielle :
   * - plusieurs sources sur la MEME adresse (MediaMTX n'en accepte qu'une) ;
   * - une adresse differente de celle affichee par StreamControl ;
   * - une cle de flux differente ;
   * - un debit que le Wi-Fi ne tient pas (la source abandonne et recommence).
   *
   * On compte les reprises : au-dela de 3 en une minute, on l'explique.
   */
  private noteReconnection(streamPath: string, streamName: string): void {
    const now = Date.now();
    const recent = (this.reconnections.get(streamPath) ?? []).filter((at) => now - at < 60_000);
    recent.push(now);
    this.reconnections.set(streamPath, recent);

    // On ne previent qu'au franchissement du seuil, pas a chaque reprise.
    if (recent.length !== 4) return;
    this.logger.warn(
      'streams',
      `"${streamName}" s'est reconnecte ${recent.length} fois en une minute. ` +
        `Causes probables, dans l'ordre : 1) une AUTRE source publie deja sur /${streamPath} ` +
        `(une seule source acceptee par adresse) ; 2) la source ne vise pas exactement ` +
        `rtmp://<IP du poste>:<port>/${streamPath} ; 3) le Wi-Fi ne tient pas le debit ` +
        `(baissez la qualite de la camera ou rapprochez-la du routeur).`,
    );
  }

  /**
   * Signale les sources qui publient sur une adresse inconnue, et les conflits
   * d'adresse (plusieurs sources sur le meme chemin).
   *
   * Le message n'est ecrit qu'une fois par chemin : sans cela, l'interrogation
   * periodique remplirait le journal.
   */
  private reportUnknownPublishers(paths: MediamtxPathState[]): void {
    const known = new Set(this.registry.list().map((endpoint) => endpoint.path));
    for (const entry of paths) {
      if (!entry.online) continue;

      // Conflit d'adresse : plusieurs sources sur le MEME chemin. MediaMTX
      // n'accepte qu'un publieur par adresse ; les autres sont refuses et
      // reessaient sans fin (deconnexions en chaine). On le dit clairement,
      // avec les adresses en cause : c'est la premiere chose a verifier quand
      // « tout se deconnecte tout le temps ».
      if ((entry.publisherCount ?? 0) > 1) {
        const key = `conflit:${entry.name}`;
        if (!this.reportedUnknown.has(key)) {
          this.reportedUnknown.add(key);
          const addrs = (entry.publisherAddrs ?? []).join(', ');
          this.logger.warn(
            'streams',
            `${entry.publisherCount} sources publient sur la MEME adresse "/${entry.name}"` +
              (addrs ? ` (${addrs})` : '') +
              `. MediaMTX n'accepte qu'une source par adresse : les autres sont refusees ` +
              `et se reconnectent sans fin. Donnez une adresse DIFFERENTE a chaque camera ` +
              `(onglet Flux), puis republiez.`,
          );
        }
      } else {
        this.reportedUnknown.delete(`conflit:${entry.name}`);
      }

      if (known.has(entry.name)) {
        this.reportedUnknown.delete(entry.name);
        continue;
      }
      if (this.reportedUnknown.has(entry.name)) continue;
      this.reportedUnknown.add(entry.name);

      const addresses = [...known];
      this.logger.warn(
        'streams',
        `Une source publie sur "/${entry.name}", qui n'existe pas dans StreamControl. ` +
          `Aucune image ne peut donc s'afficher. Adresses existantes : ` +
          `${addresses.length > 0 ? addresses.join(', ') : 'aucune'}. ` +
          `Corrigez l'adresse de la source, ou creez "/${entry.name}" dans l'onglet Flux.`,
      );
    }
  }

  /** Port du serveur de pages, tel qu'il ecoute reellement. */
  private webPagesPort(): number {
    return this.getWebPagesPort();
  }

  /** Vrai si MediaMTX tourne : sans lui, aucune adresse n'est joignable. */
  get mediamtxRunning(): boolean {
    return this.mediamtx.isRunning;
  }

  /** Construit toutes les URL d'une adresse, servies par MediaMTX. */
  buildUrls(endpoint: StreamEndpoint): EndpointUrls {
    const network = this.getNetwork();
    const host = network.primaryIPv4 ?? '127.0.0.1';
    const { rtmpPort, rtspPort } = this.settings.get().mediamtx;
    // Port reellement en service : il peut differer du reglage si celui-ci
    // etait indisponible (plage reservee par le systeme).
    const webPagesPort = this.webPagesPort();
    const streamPath = endpoint.path;

    // Les URL de lecture passent par la boucle locale : c'est une page servie
    // par StreamControl sur ce poste, et Windows bloque une requete d'un poste
    // vers sa propre adresse de reseau. Une adresse du LAN ne s'y ouvre pas.
    // L'ingestion, elle, reste sur l'IPv4 du LAN : c'est la camera qui publie.
    const loopback = '127.0.0.1';

    return {
      rtmpIngest: `rtmp://${host}:${rtmpPort}/${streamPath}`,
      srtIngest: `srt://${host}:8890?streamid=publish:${streamPath}`,
      rtspIngest: `rtsp://${host}:${rtspPort}/${streamPath}`,
      // Le HLS passe par notre serveur : les ports HTTP de MediaMTX n'ecoutent
      // que sur la boucle locale, donc rien ne doit pointer directement dessus.
      hls: `http://${loopback}:${webPagesPort}/hls/${streamPath}/index.m3u8`,
      // Notre page de lecture : elle seule refuse les adresses inconnues et
      // n'ouvre aucune session repetee cote MediaMTX.
      watch: `http://${loopback}:${webPagesPort}/watch/${streamPath}`,
      // Lecture directe par le relais WebRTC de notre serveur. La barre oblique
      // finale est indispensable : la page de MediaMTX resout « whep » et
      // « reader.js » relativement a cette adresse.
      mediamtxWatch: `http://${loopback}:${webPagesPort}/webrtc/${streamPath}/`,
      // Apercu integre au tableau de bord : meme lecteur, sans habillage.
      embed: `http://${loopback}:${webPagesPort}/embed/${streamPath}`,
      // Clip du tampon : video deplacable dans le temps, pour l'apercu et la
      // pellicule de l'onglet Replay.
      replayClip: `http://${loopback}:${webPagesPort}/clip/${streamPath}`,
      api: `http://${loopback}:${webPagesPort}/api/streams`,
    };
  }

  /** Liste les adresses avec leur etat et leurs URL. */
  list(): StreamEndpointView[] {
    return this.registry.list().map((endpoint) => ({
      ...endpoint,
      status: this.registry.getStatus(endpoint.id),
      urls: this.buildUrls(endpoint),
    }));
  }

  create(input: Partial<StreamEndpoint>): StreamMutationResult {
    try {
      const endpoint = this.registry.create({
        ...input,
        protocol: (input.protocol ?? 'rtmp') as IngestProtocol,
      });
      this.logger.info('streams', `Adresse "${endpoint.name}" creee sur /${endpoint.path}.`);
      void this.syncPaths();
      return { ok: true, endpoint: this.view(endpoint.id) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('streams', `Creation refusee : ${message}`);
      return { ok: false, message };
    }
  }

  update(id: string, patch: Partial<StreamEndpoint>): StreamMutationResult {
    try {
      this.registry.update(id, patch);
      this.logger.info('streams', `Adresse ${id} mise a jour.`);
      void this.syncPaths();
      return { ok: true, endpoint: this.view(id) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('streams', `Mise a jour refusee : ${message}`);
      return { ok: false, message };
    }
  }

  remove(id: string): StreamMutationResult {
    const endpoint = this.registry.get(id);
    if (!endpoint) return { ok: false, message: 'Adresse inconnue.' };

    this.closeViewerWindow(id);
    this.registry.remove(id);
    // Le tampon de replay du flux n'a plus d'usage : on le supprime, sinon les
    // segments s'accumulaient sur le disque pour une adresse disparue.
    void this.removeReplayBufferFor(endpoint.path);
    // Le chemin disparait de MediaMTX au prochain redemarrage : le laisser en
    // place n'empeche pas un flux fantome de publier, mais l'enregistrement
    // s'arrete de lui-meme puisqu'on ne le reconfigure plus.
    void this.syncPaths();
    this.logger.info('streams', `Adresse "${endpoint.name}" supprimee.`);
    return { ok: true };
  }

  /** Supprime le dossier de tampon d'un flux supprime. */
  private async removeReplayBufferFor(streamPath: string): Promise<void> {
    try {
      const settings = this.settings.get();
      const directory = path.join(replayBufferDir(settings.replay.path), streamPath);
      await fs.rm(directory, { recursive: true, force: true });
    } catch {
      // Dossier deja absent, ou verrouille par MediaMTX : sans consequence.
    }
  }

  /**
   * Declare chaque adresse dans MediaMTX, avec son reglage d'enregistrement.
   *
   * C'est ce qui rend l'enregistrement independant d'un flux a l'autre :
   * chaque chemin porte son propre `record`. MediaMTX n'a plus besoin d'un
   * chemin generique `all_others` pour publier, mais on le garde en secours
   * pour les sources qui publient sur une adresse inconnue.
   *
   * Appelee a chaque demarrage de MediaMTX et a chaque changement d'adresse.
   */
  async syncPaths(): Promise<void> {
    if (!this.mediamtx.isRunning) return;

    const settings = this.settings.get();
    for (const endpoint of this.registry.list()) {
      // MediaMTX n'a qu'UN reglage `record` par chemin. Quand le replay est
      // actif, il sert au tampon roulant : c'est alors la capture (voir
      // capture.ts) qui ecrit l'enregistrement demande, en recopiant les
      // segments du tampon. Les deux ne peuvent donc pas partager ce reglage.
      const options = settings.replay.enabled
        ? replayPathOptions(settings, endpoint.path)
        : buildPathOptions(settings, endpoint.path, endpoint.record === true);
      const ok = await this.mediamtx.configurePath(endpoint.path, options);
      if (!ok) {
        this.logger.warn('streams', `Chemin /${endpoint.path} non configure dans MediaMTX.`);
      }

      // Avec le replay actif, on demarre ou arrete la capture selon la demande.
      // L'echec est signale : une capture qui ne demarre pas doit se voir, pas
      // rester silencieuse (l'utilisateur croirait enregistrer).
      if (settings.replay.enabled) {
        try {
          const capturing = this.capture.isCapturing(endpoint.id);
          if (endpoint.record === true && !capturing) {
            await this.capture.start(endpoint.id, endpoint.path, endpoint.name);
          } else if (endpoint.record !== true && capturing) {
            await this.capture.stop(endpoint.id);
          }
        } catch (error) {
          this.logger.errorFrom('capture', error, `Capture de /${endpoint.path} impossible`);
        }
      }
    }
    this.logger.info('streams', `Chemins synchronises (${this.registry.list().length}).`);
    this.emit('streams-refresh');
  }

  /** Vrai si ce flux est actuellement enregistre par MediaMTX. */
  async isRecording(id: string): Promise<boolean> {
    const endpoint = this.registry.get(id);
    if (!endpoint) return false;
    return this.mediamtx.isRecording(endpoint.path);
  }

  /**
   * Sauvegarde une plage des dernieres secondes d'un flux (replay).
   *
   * @param options plage voulue, comptee depuis la fin du flux.
   */
  async saveReplay(id: string, options: SaveReplayOptions = {}): Promise<ReplayResult> {
    const endpoint = this.registry.get(id);
    if (!endpoint) return { ok: false, message: 'Flux inconnu.' };
    const settings = this.settings.get();
    return saveReplay(settings, endpoint.path, endpoint.name, this.logger, {
      ...options,
      since: options.since ?? this.publishedSince.get(id),
    });
  }

  /**
   * Prepare un replay pour un appareil du reseau (panneau distant).
   *
   * Le fichier est assemble dans un dossier temporaire, jamais dans le dossier
   * des replays du poste : c'est l'appareil qui le telecharge, puis il est
   * supprime. Rien n'est ecrit sur le poste central.
   *
   * Les assemblages passent par une FILE (deux a la fois au maximum) : quatre
   * appareils qui demandent un extrait en meme temps lancaient quatre lectures
   * completes du tampon et pouvaient affamer l'encodage en cours.
   */
  async buildReplay(id: string, options: SaveReplayOptions = {}): Promise<ReplayBuild> {
    const endpoint = this.registry.get(id);
    if (!endpoint) return { ok: false, message: 'Flux inconnu.' };
    const settings = this.settings.get();
    return this.enqueueAssembly(() =>
      buildReplay(settings, endpoint.path, this.logger, {
        ...options,
        since: options.since ?? this.publishedSince.get(id),
      }),
    );
  }

  /**
   * Execute un assemblage en limitant le nombre de traitements simultanes.
   *
   * Les extraits lisent le tampon sur le disque : les laisser tous partir en
   * meme temps pendant un direct a quatre flux ralentit MediaMTX, donc la
   * diffusion elle-meme. Deux a la fois suffisent, et l'attente reste courte
   * (un extrait de 30 s s'assemble en moins d'une seconde).
   */
  private async enqueueAssembly<T>(task: () => Promise<T>): Promise<T> {
    // File d'attente simple : on attend que la place se libere. `Promise.race`
    // sur les assemblages en cours suffit, car chacun se termine toujours
    // (succes ou echec) et est alors retire de l'ensemble.
    while (this.assemblies.size >= MAX_CONCURRENT_ASSEMBLIES) {
      await Promise.race(this.assemblies).catch(() => undefined);
    }
    const running = (async () => task())();
    this.assemblies.add(running);
    try {
      return await running;
    } finally {
      this.assemblies.delete(running);
    }
  }

  /**
   * Assemble le tampon d'un flux en une video deplacable dans le temps.
   *
   * Sert a l'apercu et a la pellicule de la timeline : un flux HLS en direct ne
   * se deplace pas, alors qu'on veut montrer l'image a un instant precis.
   */
  async buildBufferClip(id: string): Promise<ReplayClip> {
    const endpoint = this.registry.get(id);
    if (!endpoint) return { ok: false, message: 'Flux inconnu.' };
    const settings = this.settings.get();
    return this.enqueueAssembly(() =>
      buildBufferClip(settings, endpoint.path, this.logger, this.publishedSince.get(id)),
    );
  }

  /** Etat du replay pour un flux : memoire disponible et pret ou non. */
  async replayState(id: string): Promise<ReplayState> {
    const endpoint = this.registry.get(id);
    if (!endpoint) return { active: false, availableSeconds: 0, ready: false };
    const settings = this.settings.get();

    // La boucle d'interrogation tient deja ce cache a jour (chaque cycle, en
    // parallele, sans relire les segments clos). L'interface du poste et le
    // panneau distant interrogent l'etat toutes les 2 s : relire le disque pour
    // chacun saturait les lectures pendant le direct. Une valeur vieille de
    // moins de deux cycles suffit a afficher une barre qui grandit.
    const cached = this.replaySecondsCache.get(id);
    const fresh = Date.now() - (this.replaySecondsAt.get(id) ?? 0) < REPLAY_CACHE_FRESH_MS;
    if (cached !== undefined && fresh) {
      return {
        active: cached > 0,
        availableSeconds: cached,
        ready: cached >= settings.replay.minimumSeconds,
      };
    }

    const state = await replayState(settings.replay.path, endpoint.path, settings.replay.minimumSeconds, this.publishedSince.get(id));
    this.replaySecondsCache.set(id, state.availableSeconds);
    this.replaySecondsAt.set(id, Date.now());
    return state;
  }

  /** Duree de replay disponible pour un flux, en secondes. */
  async replayAvailable(id: string): Promise<number> {
    return (await this.replayState(id)).availableSeconds;
  }

  /** Vide le tampon de replay d'un flux : la duree disponible repart de zero. */
  async clearReplayBuffer(id: string): Promise<{ removed: number }> {
    const endpoint = this.registry.get(id);
    if (!endpoint) return { removed: 0 };
    const settings = this.settings.get();
    const removed = await clearReplayBuffer(settings.replay.path, endpoint.path);
    if (removed > 0) {
      this.logger.info('replay', `Tampon vide pour /${endpoint.path} : ${removed} segment(s).`);
    }
    return { removed };
  }

  status(id: string): StreamStatus {
    return this.registry.getStatus(id);
  }

  /**
   * Ouvre (ou ramene au premier plan) la fenetre de lecture integree.
   *
   * La page est celle de MediaMTX : c'est elle qui sait lire le flux, et elle
   * est servie par le meme processus qui le produit. Sans MediaMTX demarre,
   * il n'y a rien a lire : on le dit au lieu d'ouvrir une fenetre vide.
   */
  async openViewerWindow(id: string): Promise<boolean> {
    const endpoint = this.registry.get(id);
    if (!endpoint) return false;

    if (!this.mediamtx.isRunning) {
      this.logger.warn('streams', 'Fenetre de lecture refusee : MediaMTX est arrete.');
      return false;
    }

    const existing = this.viewerWindows.get(id);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
      return true;
    }

    // On charge notre page de lecture, qui lit le HLS a faible latence.
    //
    // Pourquoi pas le WebRTC de MediaMTX : il refuse purement et simplement un
    // flux H.264 contenant des images B (« WebRTC doesn't support H264 streams
    // with B-frames »), ce que produisent la plupart des cameras. Le HLS, lui,
    // accepte tout, et les parties de 200 ms le maintiennent a environ une
    // seconde du direct.
    //
    // La boucle locale evite le proxy, l'antivirus ou le pare-feu qui
    // intercepteraient une adresse du reseau.
    const url = `http://127.0.0.1:${this.webPagesPort()}/watch/${encodeURIComponent(endpoint.path)}`;

    const viewerSession = session.fromPartition(VIEWER_PARTITION);

    // Connexion directe : aucune requete ne doit sortir par un proxy.
    try {
      await viewerSession.setProxy({ mode: 'direct' });
    } catch (error) {
      this.logger.warn('streams', `Proxy non desactivable pour la fenetre de lecture : ${String(error)}`);
    }

    const window = new BrowserWindow({
      ...VIEWER_WINDOW_OPTIONS,
      title: `${endpoint.name} - StreamControl`,
      webPreferences: {
        // La page de lecture est une page web autonome : aucun acces a Node.
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        partition: VIEWER_PARTITION,
      },
    });

    window.setMenuBarVisibility(false);

    // La fenetre est enregistree AVANT le chargement : un second clic pendant
    // le chargement la retrouve, au lieu d'en creer une deuxieme qui laisserait
    // la premiere orpheline. C'est ce qui produisait « Object has been
    // destroyed » : le chargeur d'erreur visait une fenetre deja detruite.
    this.viewerWindows.set(id, window);

    window.on('closed', () => {
      if (this.viewerWindows.get(id) === window) this.viewerWindows.delete(id);
    });

    try {
      await window.loadURL(url);
    } catch (error) {
      // L'echec de chargement ne doit pas remonter comme une erreur IPC : on
      // affiche une page explicative, plus utile qu'un message technique.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error('streams', `Chargement de la fenetre de lecture impossible : ${message}`);

      // La fenetre peut avoir ete fermee pendant le chargement : toute
      // manipulation doit alors etre abandonnee.
      if (window.isDestroyed()) return false;

      // Une seule nouvelle tentative : le serveur de pages peut redemarrer au
      // moment ou l'utilisateur ouvre la fenetre.
      try {
        await window.loadURL(url);
      } catch {
        if (window.isDestroyed()) return false;
        await window
          .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(renderViewerError(endpoint.name, url, message))}`)
          .catch(() => undefined);
      }
    }

    this.logger.info('streams', `Fenetre de lecture ouverte pour "${endpoint.name}".`);
    return true;
  }

  closeViewerWindow(id: string): boolean {
    const window = this.viewerWindows.get(id);
    if (!window || window.isDestroyed()) {
      this.viewerWindows.delete(id);
      return false;
    }
    window.close();
    this.viewerWindows.delete(id);
    return true;
  }

  /** Ferme toutes les fenetres de lecture (fermeture de l'application). */
  closeAllViewerWindows(): void {
    for (const window of this.viewerWindows.values()) {
      if (!window.isDestroyed()) window.destroy();
    }
    this.viewerWindows.clear();
  }

  private view(id: string): StreamEndpointView | undefined {
    const endpoint = this.registry.get(id);
    if (!endpoint) return undefined;
    return { ...endpoint, status: this.registry.getStatus(id), urls: this.buildUrls(endpoint) };
  }

  private broadcastStreams(): void {
    this.emit('streams-changed', this.list());
  }

  /** Enregistre les adresses dans les parametres. */
  private persist(): void {
    const endpoints = this.registry.list();
    void this.settings.save({ streams: endpoints });
  }

  /** Verifie qu'un chemin est utilisable avant creation (retour immediat). */
  checkPath(path: string, excludeId?: string): string | null {
    const normalized = normalizePath(path);
    if (!normalized) return 'Le chemin ne peut pas etre vide.';
    const existing = this.registry.findByPath(normalized);
    if (existing && existing.id !== excludeId) {
      return `Le chemin "/${normalized}" est deja utilise par "${existing.name}".`;
    }
    return null;
  }

  /** Chemin absolu du fichier de parametres, affiche dans l'interface. */
  get settingsPath(): string {
    return path.join(this.settings.path);
  }

  get version(): string {
    return this.appVersion;
  }

  /** Arret propre : plus d'interrogation de l'API. */
  dispose(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.closeAllViewerWindows();
  }
}
