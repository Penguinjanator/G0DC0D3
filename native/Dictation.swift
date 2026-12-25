import Cocoa
import AVFoundation
import Speech
import NaturalLanguage

final class Dictation {
    private let engine = AVAudioEngine()
    private let audioQueue = DispatchQueue(label: "com.godmode.dictation.audio")
    private var activeRequest: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var configObserver: NSObjectProtocol?

    private var sessionGen = 0
    private var taskGen = 0
    private var finishingTaskGen: Int?
    private var finishingBaseCommitted = ""
    private var tapped = false
    private var isListening = false
    private var isStopping = false
    private var onDeviceOnly = false
    private var captureWavOnly = false
    private var wavPcmData = Data()
    private var wavConverter: AVAudioConverter?
    private let wavOutFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
    private let maxWavPcmBytes = 16000 * 2 * 600 // 10 minutes of 16kHz mono 16-bit PCM (~19.2 MB, under 25 MiB server limit)

    private var committedText = ""
    private var currentSegmentText = ""
    private var lastSegmentEndTime: TimeInterval = 0
    private var consecutiveErrors = 0
    private var rotationTimer: Timer?
    private var finishTimer: Timer?
    private var configDebounceTimer: Timer?
    private var wavPartialTimer: Timer?
    private var lastPartialWavBytes = 0
    private var lastLevelAt: TimeInterval = 0

    private var reportHandler: ((String, Bool, String?) -> Void)?
    private var wavHandler: ((String?, String?) -> Void)?
    private var wavPartialHandler: ((String) -> Void)?
    private var levelHandler: ((Double) -> Void)?

    deinit {
        removeConfigObserver()
    }

    func cancel() {
        sessionGen += 1
        taskGen += 1
        finishingTaskGen = nil
        finishingBaseCommitted = ""
        isListening = false
        isStopping = false
        invalidateTimers()
        removeConfigObserver()
        stopAudioEngine()
        swapAndFinishRequest(newRequest: nil, cancelTask: true)
        recognizer = nil
        captureWavOnly = false
        audioQueue.async { [weak self] in
            self?.wavPcmData.removeAll(keepingCapacity: false)
            self?.wavConverter = nil
            self?.lastPartialWavBytes = 0
        }
        committedText = ""
        currentSegmentText = ""
        lastSegmentEndTime = 0
        consecutiveErrors = 0
        reportHandler = nil
        wavHandler = nil
        wavPartialHandler = nil
        levelHandler = nil
    }

    private static func buildWavData(fromPcm16 pcm: Data, sampleRate: UInt32 = 16000, channels: UInt16 = 1) -> Data {
        var header = Data()
        let byteRate = sampleRate * UInt32(channels) * 2
        let blockAlign = channels * 2
        let dataSize = UInt32(pcm.count)
        let chunkSize = 36 + dataSize
        func appendLE32(_ v: UInt32) { var x = v.littleEndian; withUnsafeBytes(of: &x) { header.append(contentsOf: $0) } }
        func appendLE16(_ v: UInt16) { var x = v.littleEndian; withUnsafeBytes(of: &x) { header.append(contentsOf: $0) } }
        header.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // RIFF
        appendLE32(chunkSize)
        header.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // WAVE
        header.append(contentsOf: [0x66, 0x6d, 0x74, 0x20]) // fmt 
        appendLE32(16)
        appendLE16(1) // PCM
        appendLE16(channels)
        appendLE32(sampleRate)
        appendLE32(byteRate)
        appendLE16(blockAlign)
        appendLE16(16) // bits per sample
        header.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // data
        appendLE32(dataSize)
        header.append(pcm)
        return header
    }

    func finish() -> Bool {
        if isStopping { return true }
        guard isListening || task != nil else {
            cancel()
            return false
        }
        let wasWavMode = captureWavOnly
        let savedWavCb = wavHandler
        isListening = false
        isStopping = true
        invalidateTimers()
        removeConfigObserver()
        stopAudioEngine()

        if wasWavMode {
            let current = sessionGen
            audioQueue.async { [weak self] in
                guard let self = self else { return }
                let pcm = self.wavPcmData
                self.wavPcmData.removeAll(keepingCapacity: false)
                self.lastPartialWavBytes = 0
                self.wavConverter = nil
                let wavB64 = pcm.isEmpty ? "" : Self.buildWavData(fromPcm16: pcm).base64EncodedString()
                DispatchQueue.main.async {
                    guard self.sessionGen == current else { return }
                    self.captureWavOnly = false
                    self.isStopping = false
                    self.wavHandler = nil
                    self.wavPartialHandler = nil
                    self.levelHandler = nil
                    savedWavCb?(wavB64, nil)
                }
            }
            return true
        }

        let snapshot = combinedText()
        let currentSession = sessionGen
        let currentTask = taskGen

        audioQueue.async { [weak self] in
            guard let self = self else { return }
            let req = self.activeRequest
            self.activeRequest = nil
            req?.endAudio()
        }

        if let activeTask = task {
            activeTask.finish()
            finishTimer = Timer.scheduledTimer(withTimeInterval: 0.6, repeats: false) { [weak self] _ in
                guard let self = self, self.sessionGen == currentSession, self.taskGen == currentTask, self.isStopping else { return }
                let finalText = self.combinedText().isEmpty ? snapshot : self.combinedText()
                let cb = self.reportHandler
                self.cancel()
                cb?(finalText, true, nil)
            }
        } else {
            // In between task rotation gap — emit immediately without stalling 600ms
            let cb = reportHandler
            cancel()
            cb?(snapshot, true, nil)
        }
        return true
    }

    func startWavCapture(onLevel: ((Double) -> Void)? = nil, onPartial: ((String) -> Void)? = nil, onComplete: @escaping (String?, String?) -> Void) {
        cancel()
        let current = sessionGen
        captureWavOnly = true
        wavHandler = onComplete
        wavPartialHandler = onPartial
        levelHandler = onLevel
        isListening = true
        isStopping = false
        audioQueue.async { [weak self] in
            self?.wavPcmData.removeAll(keepingCapacity: false)
            self?.wavConverter = nil
            self?.lastPartialWavBytes = 0
        }

        AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
            DispatchQueue.main.async {
                guard let self = self, self.sessionGen == current, self.isListening else { return }
                guard granted else {
                    self.cancel()
                    onComplete(nil, "Allow microphone access in System Settings to dictate.")
                    return
                }
                do {
                    try self.installTapAndStartEngine(session: current)
                    self.observeConfigChanges(session: current)
                    if onPartial != nil {
                        var partialTicks = 0
                        self.wavPartialTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
                            guard let self = self, self.sessionGen == current, self.isListening, !self.isStopping, self.captureWavOnly else { return }
                            partialTicks += 1
                            self.audioQueue.async { [weak self] in
                                guard let self = self else { return }
                                // Pace live partials on longer recordings so WebKit IPC never stalls on multi-MB base64 strings:
                                // every 1.5s up to 30s, every 3.0s up to 90s, then record silently until Done for the final pass.
                                let count = self.wavPcmData.count
                                if count > 16000 * 2 * 90 { return }
                                if count > 16000 * 2 * 30 && (partialTicks % 2 != 0) { return }
                                // Require at least ~0.5s total audio and ~0.2s of new PCM since last partial snapshot
                                guard count >= 16000, count >= self.lastPartialWavBytes + 6400 else { return }
                                let pcm = self.wavPcmData
                                self.lastPartialWavBytes = pcm.count
                                let wavB64 = Self.buildWavData(fromPcm16: pcm).base64EncodedString()
                                DispatchQueue.main.async { [weak self] in
                                    guard let self = self, self.sessionGen == current, self.isListening, !self.isStopping else { return }
                                    self.wavPartialHandler?(wavB64)
                                }
                            }
                        }
                    }
                } catch {
                    let msg = error.localizedDescription
                    self.cancel()
                    onComplete(nil, msg)
                }
            }
        }
    }

    func start(onDeviceOnly: Bool = false, onLevel: ((Double) -> Void)? = nil, report: @escaping (String, Bool, String?) -> Void) {
        cancel()
        let current = sessionGen
        self.onDeviceOnly = onDeviceOnly
        reportHandler = report
        levelHandler = onLevel
        isListening = true
        isStopping = false

        SFSpeechRecognizer.requestAuthorization { [weak self] permission in
            DispatchQueue.main.async {
                guard let self = self, self.sessionGen == current, self.isListening else { return }
                guard permission == .authorized else {
                    self.cancel()
                    report("", true, "Allow speech recognition in System Settings to dictate.")
                    return
                }
                AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                    DispatchQueue.main.async {
                        guard let self = self, self.sessionGen == current, self.isListening else { return }
                        guard granted else {
                            self.cancel()
                            report("", true, "Allow microphone access in System Settings to dictate.")
                            return
                        }
                        do {
                            try self.startAudioPipeline(session: current)
                            self.beginRecognitionTask(session: current, gracefulOverlap: false)
                        } catch {
                            let msg = error.localizedDescription
                            self.cancel()
                            report("", true, msg)
                        }
                    }
                }
            }
        }
    }

    private func startAudioPipeline(session current: Int) throws {
        guard let service = SFSpeechRecognizer(locale: Locale.current), service.isAvailable else {
            throw NSError(domain: "Dictation", code: 1, userInfo: [NSLocalizedDescriptionKey: "Speech recognition is unavailable for this language."])
        }
        if onDeviceOnly && !service.supportsOnDeviceRecognition {
            throw NSError(domain: "Dictation", code: 3, userInfo: [NSLocalizedDescriptionKey: "On-device speech recognition is required in Local-Only Airgap mode. Enable Dictation in macOS System Settings to download offline speech assets."])
        }
        recognizer = service
        try installTapAndStartEngine(session: current)
        observeConfigChanges(session: current)
    }

    private func installTapAndStartEngine(session current: Int) throws {
        stopAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            throw NSError(domain: "Dictation", code: 2, userInfo: [NSLocalizedDescriptionKey: "No microphone is available."])
        }

        // Copy lightweight PCM buffer onto serial audioQueue so CoreAudio real-time thread never blocks on locks
        // and append() + endAudio() are strictly serialized with zero race condition.
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
            guard let self = self else { return }
            let lvl = Dictation.computeRmsLevel(buffer)
            guard let copied = Dictation.copyBuffer(buffer) else { return }
            self.audioQueue.async { [weak self] in
                guard let self = self else { return }
                if self.captureWavOnly {
                    if self.wavPcmData.count < self.maxWavPcmBytes {
                        if self.wavConverter == nil || self.wavConverter?.inputFormat != copied.format {
                            self.wavConverter = AVAudioConverter(from: copied.format, to: self.wavOutFormat)
                        }
                        if let conv = self.wavConverter {
                            let ratio = self.wavOutFormat.sampleRate / max(1.0, copied.format.sampleRate)
                            let outCap = AVAudioFrameCount(max(64, Int(ceil(Double(copied.frameLength) * ratio)) + 32))
                            if let outBuf = AVAudioPCMBuffer(pcmFormat: self.wavOutFormat, frameCapacity: outCap) {
                                var fed = false
                                var convErr: NSError?
                                conv.convert(to: outBuf, error: &convErr) { _, outStatus in
                                    if fed {
                                        outStatus.pointee = .noDataNow
                                        return nil
                                    }
                                    fed = true
                                    outStatus.pointee = .haveData
                                    return copied
                                }
                                if convErr == nil, outBuf.frameLength > 0, let ch0 = outBuf.int16ChannelData?[0] {
                                    let byteCount = Int(outBuf.frameLength) * 2
                                    self.wavPcmData.append(UnsafeBufferPointer(start: ch0, count: byteCount / 2))
                                }
                            }
                        }
                    }
                } else {
                    self.activeRequest?.append(copied)
                }
                let now = CACurrentMediaTime()
                if now - self.lastLevelAt >= 0.08 {
                    self.lastLevelAt = now
                    DispatchQueue.main.async { [weak self] in
                        guard let self = self, self.sessionGen == current, self.isListening else { return }
                        self.levelHandler?(lvl)
                    }
                }
            }
        }
        tapped = true
        engine.prepare()
        try engine.start()
    }

    private func observeConfigChanges(session current: Int) {
        removeConfigObserver()
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, self.sessionGen == current, self.isListening else { return }
            // Debounce AirPods/Bluetooth route bursts (200ms) before re-arming mic cleanly with retries.
            self.configDebounceTimer?.invalidate()
            self.configDebounceTimer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: false) { [weak self] _ in
                self?.rearmAudioEngineAfterConfigChange(session: current, attempt: 1)
            }
        }
    }

    private func rearmAudioEngineAfterConfigChange(session current: Int, attempt: Int) {
        guard self.sessionGen == current, self.isListening else { return }
        self.commitCurrentSegment()
        do {
            try self.installTapAndStartEngine(session: current)
            if !self.captureWavOnly {
                self.beginRecognitionTask(session: current, gracefulOverlap: false)
            }
        } catch {
            // macOS Bluetooth/AirPods route switches often take 300-800ms to settle; retry before giving up.
            if attempt < 3 {
                let backoff = attempt == 1 ? 0.45 : 0.9
                self.configDebounceTimer?.invalidate()
                self.configDebounceTimer = Timer.scheduledTimer(withTimeInterval: backoff, repeats: false) { [weak self] _ in
                    self?.rearmAudioEngineAfterConfigChange(session: current, attempt: attempt + 1)
                }
                return
            }
            if self.captureWavOnly {
                let wavCb = self.wavHandler
                let msg = "Microphone changed: \(error.localizedDescription)"
                // Flush any already-recorded PCM instead of discarding the user's voice prompt!
                self.audioQueue.async { [weak self] in
                    guard let self = self else { return }
                    let pcm = self.wavPcmData
                    let wavB64 = pcm.isEmpty ? nil : Self.buildWavData(fromPcm16: pcm).base64EncodedString()
                    DispatchQueue.main.async {
                        guard self.sessionGen == current else { return }
                        self.cancel()
                        wavCb?(wavB64, wavB64 == nil ? msg : nil)
                    }
                }
            } else {
                let finalText = self.combinedText()
                let cb = self.reportHandler
                self.cancel()
                cb?(finalText, true, "Microphone changed: \(error.localizedDescription)")
            }
        }
    }

    private func removeConfigObserver() {
        configDebounceTimer?.invalidate()
        configDebounceTimer = nil
        if let obs = configObserver {
            NotificationCenter.default.removeObserver(obs)
            configObserver = nil
        }
    }

    private func beginRecognitionTask(session current: Int, gracefulOverlap: Bool) {
        guard sessionGen == current, isListening, let service = recognizer else { return }
        if !engine.isRunning {
            do { try installTapAndStartEngine(session: current) } catch {}
        }

        let audio = SFSpeechAudioBufferRecognitionRequest()
        if service.supportsOnDeviceRecognition || onDeviceOnly {
            audio.requiresOnDeviceRecognition = true
        }
        audio.shouldReportPartialResults = true
        audio.taskHint = .dictation
        if #available(macOS 13.0, *) {
            audio.addsPunctuation = true
        }

        // Swap activeRequest first on serial audioQueue; finish old request gracefully on 48s rotation
        // and retain its pre-commit base so its final cumulative transcript replaces ONLY the retiring slot!
        let outgoingGen = gracefulOverlap ? taskGen : nil
        finishingTaskGen = outgoingGen
        if !gracefulOverlap {
            finishingBaseCommitted = ""
        }
        swapAndFinishRequest(newRequest: audio, cancelTask: !gracefulOverlap)
        taskGen += 1
        let thisTaskGen = taskGen
        lastSegmentEndTime = 0

        rotationTimer?.invalidate()
        rotationTimer = Timer.scheduledTimer(withTimeInterval: 48.0, repeats: false) { [weak self] _ in
            guard let self = self, self.sessionGen == current, self.taskGen == thisTaskGen, self.isListening else { return }
            self.finishingBaseCommitted = self.committedText
            self.commitCurrentSegment(retiring: true)
            self.beginRecognitionTask(session: current, gracefulOverlap: true)
        }

        task = service.recognitionTask(with: audio) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self = self, self.sessionGen == current else { return }
                if self.taskGen == thisTaskGen {
                    self.handleRecognitionCallback(session: current, result: result, error: error)
                } else if self.finishingTaskGen == thisTaskGen, let result = result {
                    // Replace ONLY the retiring task's slot relative to finishingBaseCommitted (zero duplication!).
                    if result.isFinal {
                        let finalTail = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !finalTail.isEmpty {
                            self.committedText = Self.joinSegments(self.finishingBaseCommitted, finalTail)
                            self.reportHandler?(self.combinedText(), false, nil)
                        }
                        self.finishingTaskGen = nil
                        self.finishingBaseCommitted = ""
                    }
                }
            }
        }
    }

    private func swapAndFinishRequest(newRequest: SFSpeechAudioBufferRecognitionRequest?, cancelTask: Bool) {
        let outgoingTask = task
        task = nil
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            let outgoingReq = self.activeRequest
            self.activeRequest = newRequest
            outgoingReq?.endAudio()
        }
        if cancelTask {
            outgoingTask?.cancel()
        } else {
            outgoingTask?.finish()
        }
    }

    private func handleRecognitionCallback(session current: Int, result: SFSpeechRecognitionResult?, error: Error?) {
        if let result = result {
            let raw = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
            let segs = result.bestTranscription.segments
            let firstTs = segs.first?.timestamp ?? 0
            let lastEnd = segs.last.map { $0.timestamp + $0.duration } ?? lastSegmentEndTime

            if !raw.isEmpty {
                consecutiveErrors = 0
                if !currentSegmentText.isEmpty && Dictation.didUtteranceReset(previous: currentSegmentText, incoming: raw, previousEndTs: lastSegmentEndTime, incomingStartTs: firstTs) {
                    commitCurrentSegment()
                }
                currentSegmentText = raw
                lastSegmentEndTime = max(lastEnd, lastSegmentEndTime)
            } else if !currentSegmentText.isEmpty {
                commitCurrentSegment()
            }

            if result.isFinal {
                commitCurrentSegment()
                if isStopping {
                    let finalText = combinedText()
                    let cb = reportHandler
                    cancel()
                    cb?(finalText, true, nil)
                } else if isListening {
                    reportHandler?(combinedText(), false, nil)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                        guard let self = self, self.sessionGen == current, self.isListening else { return }
                        self.beginRecognitionTask(session: current, gracefulOverlap: false)
                    }
                }
                return
            }

            reportHandler?(combinedText(), false, nil)
        }

        if let error = error {
            commitCurrentSegment()
            if isStopping {
                let finalText = combinedText()
                let cb = reportHandler
                cancel()
                cb?(finalText, true, nil)
                return
            }

            let nsErr = error as NSError
            let isBenignPauseOrRotation = Dictation.isBenignSpeechError(nsErr)
            if isListening && isBenignPauseOrRotation && consecutiveErrors < 6 {
                consecutiveErrors += 1
                reportHandler?(combinedText(), false, nil)
                let delay = min(0.5, 0.12 * Double(consecutiveErrors))
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    guard let self = self, self.sessionGen == current, self.isListening else { return }
                    self.beginRecognitionTask(session: current, gracefulOverlap: false)
                }
                return
            }

            let finalText = combinedText()
            let cb = reportHandler
            cancel()
            cb?(finalText, true, nsErr.localizedDescription)
        }
    }

    private func commitCurrentSegment(retiring: Bool = false) {
        if !retiring {
            finishingTaskGen = nil
            finishingBaseCommitted = ""
        }
        let trimmed = currentSegmentText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            currentSegmentText = ""
            return
        }
        committedText = Dictation.joinSegments(committedText, trimmed)
        currentSegmentText = ""
        lastSegmentEndTime = 0
    }

    private func combinedText() -> String {
        return Dictation.joinSegments(committedText, currentSegmentText)
    }

    private func invalidateTimers() {
        rotationTimer?.invalidate()
        rotationTimer = nil
        finishTimer?.invalidate()
        finishTimer = nil
        wavPartialTimer?.invalidate()
        wavPartialTimer = nil
    }

    private func stopAudioEngine() {
        if engine.isRunning { engine.stop() }
        if tapped {
            engine.inputNode.removeTap(onBus: 0)
            tapped = false
        }
        engine.reset()
    }

    private static func copyBuffer(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return nil }
        copy.frameLength = buffer.frameLength
        // Handle interleaved and non-interleaved PCM (Float32 / Int16 / Int32) safely via AudioBufferList.
        let srcList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: buffer.audioBufferList))
        let dstList = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        guard srcList.count == dstList.count, !srcList.isEmpty else { return nil }
        for i in 0..<srcList.count {
            guard let srcData = srcList[i].mData, let dstData = dstList[i].mData else { return nil }
            let byteCount = min(Int(srcList[i].mDataByteSize), Int(dstList[i].mDataByteSize))
            if byteCount > 0 {
                memcpy(dstData, srcData, byteCount)
            }
        }
        return copy
    }

    private static func isCjkScalar(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        return (0x3040...0x30FF).contains(v) || (0x3400...0x9FFF).contains(v) || (0xF900...0xFAFF).contains(v) || (0x3000...0x303F).contains(v)
    }

    private static func isNonCjkWordScalar(_ scalar: UnicodeScalar) -> Bool {
        return CharacterSet.alphanumerics.contains(scalar) && !isCjkScalar(scalar)
    }

    private static func joinSegments(_ left: String, _ right: String) -> String {
        let a = left.trimmingCharacters(in: .whitespacesAndNewlines)
        let b = right.trimmingCharacters(in: .whitespacesAndNewlines)
        if a.isEmpty { return b }
        if b.isEmpty { return a }
        let al = a.lowercased()
        let bl = b.lowercased()
        if al == bl { return a }
        if al.hasSuffix(bl) {
            let splitIdx = al.index(al.endIndex, offsetBy: -bl.count)
            let beforeScalar = splitIdx > al.startIndex ? al[al.index(before: splitIdx)].unicodeScalars.last : nil
            let firstRight = bl.unicodeScalars.first
            if beforeScalar == nil || !isNonCjkWordScalar(beforeScalar!) || firstRight == nil || !isNonCjkWordScalar(firstRight!) {
                return a
            }
        }
        if bl.hasPrefix(al) {
            let splitIdx = bl.index(bl.startIndex, offsetBy: al.count)
            let afterScalar = splitIdx < bl.endIndex ? bl[splitIdx].unicodeScalars.first : nil
            let lastLeft = al.unicodeScalars.last
            if afterScalar == nil || !isNonCjkWordScalar(afterScalar!) || lastLeft == nil || !isNonCjkWordScalar(lastLeft!) {
                return b
            }
        }
        let startsPunct = b.first.map { ",.!?;:。、！？".contains($0) } == true
        let cjkBoundary = (a.unicodeScalars.last.map(isCjkScalar) == true) && (b.unicodeScalars.first.map(isCjkScalar) == true)
        let joiner = (startsPunct || cjkBoundary) ? "" : " "
        return a + joiner + b
    }

    private static func normalizeWords(_ text: String) -> [String] {
        let lowered = text.lowercased()
        let tokenizer = NLTokenizer(unit: .word)
        tokenizer.string = lowered
        var words: [String] = []
        tokenizer.enumerateTokens(in: lowered.startIndex..<lowered.endIndex) { range, _ in
            let token = String(lowered[range]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !token.isEmpty { words.append(token) }
            return true
        }
        if !words.isEmpty { return words }
        return lowered
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
    }

    private static let spokenNumberWords: Set<String> = [
        "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
        "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
        "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "seventy",
        "eighty", "ninety", "hundred", "thousand", "million", "billion", "dollar", "dollars",
        "percent", "first", "second", "third", "am", "pm", "clock"
    ]

    private static func isLikelyNumberOrTimeReformat(prevWords: [String], nextWords: [String], incoming: String) -> Bool {
        guard incoming.rangeOfCharacter(from: .decimalDigits) != nil else { return false }
        guard !prevWords.isEmpty, nextWords.count <= 3 else { return false }
        let numberHits = prevWords.filter { spokenNumberWords.contains($0) }.count
        let ratio = Double(numberHits) / Double(prevWords.count)
        let nextDigitWords = nextWords.filter { $0.rangeOfCharacter(from: .decimalDigits) != nil }.count
        return numberHits >= 1 && ratio >= 0.6 && nextDigitWords >= 1 && nextWords.count <= prevWords.count
    }

    private static func didUtteranceReset(previous: String, incoming: String, previousEndTs: TimeInterval, incomingStartTs: TimeInterval) -> Bool {
        let prevWords = normalizeWords(previous)
        let nextWords = normalizeWords(incoming)
        guard !prevWords.isEmpty, !nextWords.isEmpty else { return false }

        let checkCount = min(2, prevWords.count, nextWords.count)
        var prefixMatches = 0
        for i in 0..<checkCount {
            if prevWords[i] == nextWords[i] || prevWords[i].hasPrefix(nextWords[i]) || nextWords[i].hasPrefix(prevWords[i]) {
                prefixMatches += 1
            }
        }
        if prefixMatches == checkCount && nextWords.count >= max(1, prevWords.count - 2) {
            return false
        }

        // Timestamp gap wins FIRST so a real pause before a numeric phrase never erases the prior sentence!
        if previousEndTs > 0.2 && incomingStartTs >= previousEndTs + 0.65 && incoming.count < previous.count {
            return true
        }

        // Guard against in-place Apple Speech reformatting spoken numbers/currencies/times ("one hundred dollars" -> "$100").
        if isLikelyNumberOrTimeReformat(prevWords: prevWords, nextWords: nextWords, incoming: incoming) {
            return false
        }

        let prevSet = Set(prevWords)
        let shared = nextWords.filter { prevSet.contains($0) }.count
        let overlap = Double(shared) / Double(max(1, min(prevWords.count, nextWords.count)))
        if prevWords.count >= 3 && nextWords.count >= 2 && prefixMatches == 0 && overlap < 0.25 {
            return true
        }

        if previous.count >= 6 && incoming.count < Int(Double(previous.count) * 0.7) && prefixMatches == 0 {
            return true
        }
        if prevWords.count >= 3 && nextWords.count <= max(2, prevWords.count / 2) && prefixMatches == 0 {
            return true
        }
        return false
    }

    private static func isBenignSpeechError(_ error: NSError) -> Bool {
        let benignCodes: Set<Int> = [203, 209, 216, 301, 1101, 1107, 1110]
        if benignCodes.contains(error.code) { return true }
        let msg = error.localizedDescription.lowercased()
        return msg.contains("no speech detected") || msg.contains("canceled") || msg.contains("cancelled") || msg.contains("retry")
    }

    private static func computeRmsLevel(_ buffer: AVAudioPCMBuffer) -> Double {
        let count = Int(buffer.frameLength)
        guard count > 0 else { return 0 }
        let stride = max(1, buffer.format.isInterleaved ? Int(buffer.format.channelCount) : 1)
        let step = 4 * stride
        var sum: Double = 0
        var samples = 0
        if let channel = buffer.floatChannelData?[0] {
            var i = 0
            while i < count * stride {
                let s = Double(channel[i])
                sum += s * s
                samples += 1
                i += step
            }
        } else if let channel = buffer.int16ChannelData?[0] {
            let scale = 1.0 / Double(Int16.max)
            var i = 0
            while i < count * stride {
                let s = Double(channel[i]) * scale
                sum += s * s
                samples += 1
                i += step
            }
        } else if let channel = buffer.int32ChannelData?[0] {
            let scale = 1.0 / Double(Int32.max)
            var i = 0
            while i < count * stride {
                let s = Double(channel[i]) * scale
                sum += s * s
                samples += 1
                i += step
            }
        } else {
            return 0
        }
        guard samples > 0 else { return 0 }
        let rms = sqrt(sum / Double(samples))
        return min(1.0, max(0.0, sqrt(rms) * 3.6))
    }
}
