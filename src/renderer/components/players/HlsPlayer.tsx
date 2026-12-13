import Hls, { CapLevelController } from 'hls.js'
import { useEffect, useRef } from 'react'

interface Props {
  url: string
  muted: boolean
  /** Hauteur maximale des qualités choisies (ex. 720) ; absente : pas de plafond. */
  maxHeight?: number
  onFatal: () => void
}

const MAX_NETWORK_RETRIES = 3
const STALL_TIMEOUT_MS = 30_000

// Plafond de hauteur propre à chaque lecteur, lu par HeightCapController.
const heightCaps = new WeakMap<Hls, number>()
const capControllers = new WeakMap<Hls, HeightCapController>()

/**
 * Ajoute au plafond « taille du lecteur » de hls.js (capLevelToPlayerSize) un plafond de hauteur :
 * hls.js réécrit lui-même autoLevelCapping, on ne peut donc pas le fixer de l'extérieur.
 */
class HeightCapController extends CapLevelController {
  private readonly player: Hls

  constructor(hls: Hls) {
    super(hls)
    this.player = hls
    capControllers.set(hls, this)
  }

  getMaxLevel(capLevelIndex: number): number {
    const maxHeight = heightCaps.get(this.player) ?? Infinity
    const levels = this.player.levels
    let index = capLevelIndex
    while (index > 0 && levels[index].height > maxHeight) index--
    return super.getMaxLevel(index)
  }
}

export function HlsPlayer({ url, muted, maxHeight, onFatal }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const maxHeightRef = useRef(maxHeight)
  maxHeightRef.current = maxHeight
  const onFatalRef = useRef(onFatal)
  onFatalRef.current = onFatal

  useEffect(() => {
    const video = videoRef.current!
    if (!Hls.isSupported()) {
      video.src = url
      return
    }

    // capLevelToPlayerSize : une miniature ne télécharge pas la qualité 1080p.
    const hls = new Hls({
      capLevelToPlayerSize: true,
      capLevelController: HeightCapController,
      liveDurationInfinity: true,
      // Tampons courts : six directs en parallèle, sans retour en arrière. maxMaxBufferLength
      // empêche hls.js d'allonger le tampon avant sur les flux à faible débit.
      maxBufferLength: 20,
      maxMaxBufferLength: 20,
      backBufferLength: 5
    })
    if (maxHeightRef.current != null) heightCaps.set(hls, maxHeightRef.current)
    hlsRef.current = hls
    // Un seul signalement d'échec par lecteur, sinon StreamPlayer sauterait une source.
    let failed = false
    const fail = () => {
      if (failed) return
      failed = true
      onFatalRef.current()
    }
    let mediaRecovered = false
    let networkRetries = 0

    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return
      // hls.js a déjà épuisé ses propres tentatives : un manifest injoignable est définitif,
      // une coupure en cours de lecture mérite quelques relances.
      const midStream = data.type === Hls.ErrorTypes.NETWORK_ERROR && data.frag != null
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
        mediaRecovered = true
        hls.recoverMediaError()
      } else if (midStream && networkRetries < MAX_NETWORK_RETRIES) {
        networkRetries++
        setTimeout(() => hls.startLoad(), 2000 * networkRetries)
      } else {
        fail()
      }
    })
    hls.on(Hls.Events.FRAG_LOADED, () => {
      networkRetries = 0
    })

    // Chien de garde : un flux qui n'avance plus (ou n'a jamais démarré) passe à la source suivante.
    let lastTime = -1
    let stalledSince = Date.now()
    const watchdog = setInterval(() => {
      if (document.visibilityState !== 'visible' || video.currentTime !== lastTime) {
        lastTime = video.currentTime
        stalledSince = Date.now()
      } else if (Date.now() - stalledSince > STALL_TIMEOUT_MS) {
        clearInterval(watchdog)
        fail()
      }
    }, 2000)

    // Pas de bouton lecture : un flux ne doit jamais rester en pause (Chromium suspend les
    // vidéos muettes quand la fenêtre est masquée). À la reprise, on revient au direct.
    const resume = () => {
      if (document.visibilityState !== 'visible') return
      const live = hls.liveSyncPosition
      if (live != null && live - video.currentTime > 10) video.currentTime = live
      video.play().catch(() => {})
    }
    video.addEventListener('pause', resume)
    document.addEventListener('visibilitychange', resume)

    hls.loadSource(url)
    hls.attachMedia(video)
    video.play().catch(() => {})
    return () => {
      clearInterval(watchdog)
      video.removeEventListener('pause', resume)
      document.removeEventListener('visibilitychange', resume)
      hls.destroy()
      hlsRef.current = null
    }
  }, [url])

  // Changement de plafond (flux agrandi ou rendu à la grille) : appliqué aussitôt. En montée,
  // hls.js vide le tampon pour passer sans attendre à la meilleure qualité.
  useEffect(() => {
    const hls = hlsRef.current
    if (!hls) return
    if (maxHeight != null) heightCaps.set(hls, maxHeight)
    else heightCaps.delete(hls)
    if (hls.levels.length > 1) capControllers.get(hls)?.detectPlayerSize()
  }, [maxHeight])

  useEffect(() => {
    const video = videoRef.current!
    video.muted = muted
    if (!muted) {
      video.volume = 1
      video.play().catch(() => {})
    }
  }, [muted])

  return <video ref={videoRef} className="player" autoPlay muted playsInline disablePictureInPicture />
}
