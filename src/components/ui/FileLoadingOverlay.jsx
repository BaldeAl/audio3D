import { useAudio } from '../../context/AudioContext'

export default function FileLoadingOverlay() {
  const { isLoadingFiles, loadingStatus, loadingSub } = useAudio()

  if (!isLoadingFiles) return null

  return (
    <div className="file-loading-backdrop">
      <div className="file-loading-card">
        <div className="file-loading-spinner">
          <div className="spin-ring ring-1"></div>
          <div className="spin-ring ring-2"></div>
        </div>
        <h3>Importation Audio</h3>
        <p className="file-loading-status">{loadingStatus || 'Traitement en cours...'}</p>
        <span className="file-loading-sub">{loadingSub || 'Décodage local & analyse spectrale'}</span>
      </div>
    </div>
  )
}
