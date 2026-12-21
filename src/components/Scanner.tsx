import { CameraOff } from 'lucide-react'
import ScanAlternatives from './mobile/ScanAlternatives'
import { Segments } from './mobile/WalletTools'
import Button from './Button'
import ButtonsOnBottom from './ButtonsOnBottom'
import Content from './Content'
import ErrorMessage from './Error'
import Header from './Header'
import Padded from './Padded'
import { QRCanvas, frameLoop, frontalCamera } from 'qr/dom.js'
import { useRef, useEffect, useState, type ReactNode } from 'react'
import { extractError } from '../lib/error'
import { cameraErrorText, queryCameraPermission } from '../lib/camera'
import { useTranslation } from '../providers/language'
import QrScanner from 'qr-scanner'

const videoStyle: React.CSSProperties = {
  borderRadius: '0.5rem',
  margin: '0 auto',
}

interface ScannerProps {
  walletScan?: boolean
  readerPicker?: ReactNode
  close: () => void
  label: string
  onData: (arg0: string) => void
  onError: (arg0: string) => void
  onSwitch?: () => void
  calculateScanRegion?: (v: HTMLVideoElement) => QrScanner.ScanRegion
}

export default function Scanner({ close, label, onData, onError, walletScan }: ScannerProps) {
  const { t } = useTranslation()
  const [currentImplementation, setCurrentImplementation] = useState<'qr' | 'qrmini' | 'mills'>('qr')

  const handleSwitch = () => {
    setCurrentImplementation(
      currentImplementation === 'qr' ? 'qrmini' : currentImplementation === 'qrmini' ? 'mills' : 'qr',
    )
  }

  const readers = { qr: t('mobile.normal'), qrmini: t('mobile.small'), mills: t('mobile.alternate') }
  const readerPicker = walletScan ? (
    <Segments
      label={label}
      options={Object.values(readers)}
      value={readers[currentImplementation]}
      onSelect={(option) =>
        setCurrentImplementation(option === readers.qr ? 'qr' : option === readers.qrmini ? 'qrmini' : 'mills')
      }
    />
  ) : null
  const frame = { walletScan, readerPicker }
  return currentImplementation === 'qr' ? (
    <ScannerQr {...frame} close={close} label={label} onData={onData} onError={onError} onSwitch={handleSwitch} />
  ) : currentImplementation === 'qrmini' ? (
    <ScannerQrMini {...frame} close={close} label={label} onData={onData} onError={onError} onSwitch={handleSwitch} />
  ) : (
    <ScannerMills {...frame} close={close} label={label} onData={onData} onError={onError} onSwitch={handleSwitch} />
  )
}

function ScannerMills({ readerPicker, walletScan, close, label, onData, onError, onSwitch }: ScannerProps) {
  const { t } = useTranslation()
  const [error, setError] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)

  const stop = useRef<() => void>(() => {})

  useEffect(() => {
    let disposed = false
    let camera: Awaited<ReturnType<typeof frontalCamera>> | undefined
    let cancel: (() => void) | undefined
    const stopScan = () => {
      disposed = true
      cancel?.()
      camera?.stop()
    }
    stop.current = stopScan
    const startCameraCapture = async () => {
      if (!videoRef.current) return
      try {
        const canvas = new QRCanvas()
        const active = await frontalCamera(videoRef.current)
        if (disposed) return active.stop()
        camera = active
        const devices = await active.listDevices()
        if (disposed) return
        await active.setDevice(devices[devices.length - 1].deviceId)
        if (disposed) return active.stop()
        cancel = frameLoop(() => {
          if (disposed) return
          const res = active.readFrame(canvas)
          if (res) {
            stopScan()
            onData(res)
          }
        })
      } catch (e) {
        if (disposed) return
        stopScan()
        onError(extractError(e))
        setError(true)
      }
    }
    void startCameraCapture()
    return stopScan
  }, [])

  const stopScan = () => stop.current()

  const handleClose = () => {
    stopScan()
    close()
  }

  const handleSwitch = () => {
    stopScan()
    if (onSwitch) onSwitch()
  }

  return (
    <>
      <Header
        auxFunc={walletScan ? undefined : handleSwitch}
        auxText={walletScan ? undefined : 'M'}
        text={label}
        back={handleClose}
      />
      <Content>
        <Padded>
          {readerPicker}
          <ErrorMessage error={error} text={t('scanner.cameraError')} />
          <video className={walletScan ? 'dw-camera w-full' : undefined} style={videoStyle} ref={videoRef} />
          {walletScan ? (
            <ScanAlternatives
              onData={(data) => {
                stopScan()
                onData(data)
              }}
            />
          ) : null}
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <Button onClick={handleClose} label={t('common.cancel')} />
      </ButtonsOnBottom>
    </>
  )
}

function ScannerQr({
  walletScan,
  readerPicker,
  calculateScanRegion,
  close,
  label,
  onData,
  onError,
  onSwitch,
}: ScannerProps) {
  const { t } = useTranslation()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  const videoRef = useRef<HTMLVideoElement>(null)
  const qrScanner = useRef<QrScanner | null>(null)

  useEffect(() => {
    if (!videoRef.current) return
    qrScanner.current = new QrScanner(
      videoRef.current,
      (result) => {
        stopScan()
        onData(result.data)
      },
      {
        maxScansPerSecond: 100,
        highlightScanRegion: true,
        highlightCodeOutline: true,
        onDecodeError: () => {},
        calculateScanRegion,
      },
    )
    let cancelled = false
    qrScanner.current.start().catch(async () => {
      // qr-scanner throws the same 'Camera not found.' whatever went wrong,
      // so the permission is what tells us if the user blocked the camera
      const text = cameraErrorText(await queryCameraPermission(), t)
      if (cancelled) return
      onError(text)
      setError(text)
    })
    return () => {
      cancelled = true
      stopScan()
    }
  }, [attempt])

  const stopScan = () => {
    qrScanner.current?.destroy()
    qrScanner.current = null
  }

  const handleClose = () => {
    stopScan()
    close()
  }

  // re-prompts if the prompt was only dismissed, and picks up a permission
  // the user has just unblocked in the browser settings
  const handleRetry = () => {
    onError('')
    setError('')
    setAttempt((n) => n + 1)
  }

  const handleSwitch = () => {
    stopScan()
    if (onSwitch) onSwitch()
  }

  return (
    <>
      <Header
        auxFunc={walletScan ? undefined : handleSwitch}
        auxText={walletScan ? undefined : calculateScanRegion ? 'q' : 'Q'}
        text={label}
        back={handleClose}
      />
      <Content>
        <Padded>
          {readerPicker}
          {walletScan && error ? (
            <div className='dw-wave dw-camera-error' role='alert' data-testid='error-message'>
              <CameraOff aria-hidden size={32} strokeWidth={1.6} />
              <p>{error}</p>
            </div>
          ) : (
            <ErrorMessage error={Boolean(error)} text={error} />
          )}
          <div id='video-wrapper' className={walletScan && !error ? 'dw-camera' : undefined}>
            {error ? null : <video id='qr-scanner' ref={videoRef} style={videoStyle} />}
          </div>
          {walletScan ? (
            <ScanAlternatives
              onData={(data) => {
                stopScan()
                onData(data)
              }}
            />
          ) : null}
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {error ? <Button onClick={handleRetry} label={t('scanner.tryAgain')} /> : null}
        <Button onClick={handleClose} label={t('common.cancel')} secondary={Boolean(error)} />
      </ButtonsOnBottom>
    </>
  )
}

function ScannerQrMini(props: ScannerProps) {
  // Make scan region smaller to match better small qr codes
  const calculateScanRegion = (v: HTMLVideoElement): QrScanner.ScanRegion => {
    const smallestDimension = Math.min(v.videoWidth, v.videoHeight)
    const scanRegionSize = Math.round((1 / 4) * smallestDimension)
    let region: QrScanner.ScanRegion = {
      x: Math.round((v.videoWidth - scanRegionSize) / 2),
      y: Math.round((v.videoHeight - scanRegionSize) / 2),
      width: scanRegionSize,
      height: scanRegionSize,
    }
    return region
  }

  return <ScannerQr {...props} calculateScanRegion={calculateScanRegion} />
}
