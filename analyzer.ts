import { CONFIG, ERROR_CODES } from "./config.js";
import { REGEX, parseLogDateTime, formatLogDateTime } from "./patterns.js";
import type { DiskInfo, TicketInfo, MediaErrorGroupReport } from "./reporter.js";

export interface StorageConfig {
  Model: string;
  MaxRespTime: string;
  MaxTag: string;
  MaxIOTimeout: string;
  DiskList: Array<DiskInfo>;
}

export interface RebuildRecord {
  LDID: string;
  StartTime: Date;
  EndTime: Date | null;
}

interface SectorItem {
  DriveID: number;
  GBZone: number;
  Time: Date;
}

export interface AnalyzeState {
  allQMSTicketDB: Array<TicketInfo>;
  analysisQMSTicketDB: Array<TicketInfo>;
  errorLogList: Array<string>;
  logList: Array<string>;
  analysisResultList: Array<string>;
  analysisDisks: Array<{ Vendor: string; Model: string; Count: number }>;
  numOfDrvFailCase: number;
  numOfFailDrvBeforeErr: number;
  numOfFailDrvAfterErr: number;
  totalFailButNotFound: number;
  totalAnalysisButNotFail: number;
}

function getErrorType(drvEvent: string): number {
  if (REGEX.smartError.test(drvEvent)) return 2;
  if (REGEX.ioError.test(drvEvent)) return 3;
  if (REGEX.ioTimeout.test(drvEvent)) return 1;
  if (REGEX.hwError.test(drvEvent)) return 4;
  return -2;
}

function getDrvFailureReason(failureEvent: string, scsiId: number): number {
  const m62 = failureEvent.match(REGEX.debM62);
  if (m62?.groups?.ID) {
    return parseInt(m62.groups.ID, 16) === scsiId ? 1 : -1;
  }
  const hiLat = failureEvent.match(REGEX.debHighLatency);
  if (hiLat?.groups?.ID) {
    return Number(hiLat.groups.ID) === scsiId ? 2 : -1;
  }
  const drvCh = failureEvent.match(REGEX.debDriveChannel);
  if (drvCh?.groups?.ID) {
    return Number(drvCh.groups.ID) === scsiId ? 3 : -1;
  }
  return -1;
}

function getDriveFailureEvent(disk: DiskInfo | undefined, scsiId: number, drvErrLog: Array<string>): string | null {
  for (const drvEvent of drvErrLog) {
    const m = drvEvent.match(REGEX.chlId1) || drvEvent.match(REGEX.chlId2);
    if (m?.groups?.ID && Number(m.groups.ID) === scsiId) {
      if (disk) {
        disk.Failure = 2;
        disk.FailureReason = getErrorType(drvEvent);
        if (disk.FailureReason !== -2) {
          return drvEvent;
        }
      }
    }
  }
  return null;
}

function traceLDRebuilding(rebuildList: Array<RebuildRecord>, ldId: string, time: Date): boolean {
  const t = time.getTime();
  return rebuildList.some(
    (r) => r.LDID === ldId && r.EndTime !== null && r.StartTime.getTime() <= t && t <= r.EndTime.getTime()
  );
}

export function analyzeTicketDisks(params: {
  officeID: string;
  idPart: string;
  qmsIssueTime: Date;
  thisTicket: TicketInfo;
  storageConfig: StorageConfig | null;
  diskMap: Map<number, string>;
  sortedFinalAnalysisReport: Array<MediaErrorGroupReport>;
  drvErrMatches: Array<string>;
  debList: Array<string>;
  rebuildSeq: Array<RebuildRecord>;
  state: AnalyzeState;
}): { doMore: boolean; supportElapsed: boolean } {
  const {
    officeID,
    idPart,
    qmsIssueTime,
    thisTicket,
    storageConfig,
    diskMap,
    sortedFinalAnalysisReport,
    drvErrMatches,
    debList,
    rebuildSeq,
    state,
  } = params;

  let scsiId = -1;
  let badSector = 0;
  let maxBadSector = 0;
  let driveIsFailed = 0;
  let numOfDrvFail = 0;
  let numOfDrvFailButNotFound = 0;
  let numOfDrvFailBeforeErrInThisQMS = 0;
  let numOfDrvFailAfterErrInThisQMS = 0;
  let numOfAnalysisDrv = 0;
  let lastTime: Date | null = null;
  let doMore = false;
  let supportElapsed = false;
  let currDisk: DiskInfo | undefined;
  let workingReport = new Array<SectorItem>();

  const maxAnalysisMs = CONFIG.minAnalysisDaysBeforeIssued * 24 * 60 * 60 * 1000;
  const maxNumOfBadSectors =
    storageConfig && Number(storageConfig.MaxTag) > 8
      ? Number(storageConfig.MaxTag) + 1
      : CONFIG.defMaxNumOfBadSector;

  const recordDiskModel = (vp: string) => {
    const parts = vp.split(/\s+/);
    const vendor = parts[0] ?? "";
    const model = parts[1] ?? "";
    const found = state.analysisDisks.find((d) => d.Vendor === vendor && d.Model === model);
    if (found) found.Count++;
    else state.analysisDisks.push({ Vendor: vendor, Model: model, Count: 1 });
  };

  const writeTicketHeader = () => {
    state.analysisResultList.push("QMS: " + officeID + " SerialNumber: " + idPart);
    state.analysisResultList.push("  Maximum Drive Response Timeout: " + (storageConfig?.MaxRespTime ?? "N/A"));
    state.analysisResultList.push("  Maximum Tag Count: " + (storageConfig?.MaxTag ?? "N/A"));
    state.analysisResultList.push("  Disk I/O Timeout(Sec): " + (storageConfig?.MaxIOTimeout ?? "N/A"));
  };

  for (const entry of sortedFinalAnalysisReport) {
    if (entry.DriveID === undefined || entry.DriveID === null) continue;

    if (scsiId === -1) {
      scsiId = entry.DriveID;
      currDisk = storageConfig?.DiskList.find((d) => d.ID === scsiId);
      if (currDisk) {
        workingReport.push({ DriveID: entry.DriveID, GBZone: entry.StartGB, Time: entry.StartTime });
        lastTime = entry.StartTime;
        if (traceLDRebuilding(rebuildSeq, currDisk.LDID, lastTime)) {
          currDisk.IgnorenumOfBadSector++;
        } else {
          currDisk.numOfBadSector++;
        }
        if (entry.Elapsed !== 0) {
          currDisk.Elapsed = entry.Elapsed;
          supportElapsed = true;
        }
      } else {
        state.errorLogList.push(officeID + ": 找不到 SCSI ID:" + scsiId + "。");
        scsiId = -1;
      }
      continue;
    }

    if (entry.DriveID !== scsiId) {
      if (badSector <= maxNumOfBadSectors && badSector >= CONFIG.defMinNumOfBadSector && driveIsFailed === 0) {
        if (currDisk) {
          currDisk.numOfBadSector = Math.max(maxBadSector, badSector);
          const drvEvent = getDriveFailureEvent(currDisk, scsiId, drvErrMatches);
          thisTicket.DiskList.push(currDisk);
          if (drvEvent) {
            if (currDisk.Failure === 2 && currDisk.FailureReason === -2) doMore = true;
            numOfDrvFail++;
            state.numOfDrvFailCase++;
            numOfDrvFailButNotFound++;
            state.analysisResultList.push("", "    " + (diskMap.get(scsiId) ?? ""), drvEvent);
            state.logList.push(drvEvent);
            recordDiskModel(currDisk.VendorProduct);
          } else {
            numOfAnalysisDrv++;
          }
        }
      } else if (badSector !== 0 && currDisk) {
        currDisk.numOfBadSector = Math.max(maxBadSector, workingReport.length);
      }

      driveIsFailed = 0;
      scsiId = entry.DriveID;
      currDisk = storageConfig?.DiskList.find((d) => d.ID === scsiId);
      workingReport = new Array<SectorItem>();
      badSector = 0;
      maxBadSector = 0;

      if (currDisk) {
        workingReport.push({ DriveID: entry.DriveID, GBZone: entry.StartGB, Time: entry.StartTime });
        lastTime = entry.StartTime;
        if (entry.Elapsed !== 0) {
          currDisk.Elapsed = entry.Elapsed;
          supportElapsed = true;
        }
      } else {
        state.errorLogList.push(officeID + ": 找不到 SCSI ID:" + scsiId + "。");
        scsiId = -1;
      }
    }

    const rebuilding = currDisk ? traceLDRebuilding(rebuildSeq, currDisk.LDID, entry.StartTime) : false;
    if (!rebuilding && scsiId === entry.DriveID) {
      const diffDays = lastTime ? Math.abs(entry.StartTime.getTime() - lastTime.getTime()) / (86400 * 1000) : 0;

      if (driveIsFailed === 0 && diffDays > CONFIG.weekThresholdDays) {
        const sortingReport = new Array<SectorItem>();
        for (const item of workingReport) {
          if (entry.StartGB !== item.GBZone) {
            const itemDays = Math.abs(entry.StartTime.getTime() - item.Time.getTime()) / (86400 * 1000);
            if (itemDays <= CONFIG.weekThresholdDays) {
              sortingReport.push({ DriveID: item.DriveID, GBZone: item.GBZone, Time: item.Time });
              if (sortingReport.length === 1) lastTime = item.Time;
            }
          }
        }
        maxBadSector = Math.max(maxBadSector, workingReport.length);
        workingReport = sortingReport.concat([{ DriveID: entry.DriveID, GBZone: entry.StartGB, Time: entry.StartTime }]);
        if (workingReport.length === 1) lastTime = entry.StartTime;
        badSector = workingReport.length;
      } else if (driveIsFailed === 0) {
        const sortingReport = new Array<SectorItem>();
        for (const item of workingReport) {
          if (entry.StartGB !== item.GBZone) {
            sortingReport.push({ DriveID: item.DriveID, GBZone: item.GBZone, Time: item.Time });
            if (sortingReport.length === 1) lastTime = item.Time;
          }
        }
        maxBadSector = Math.max(maxBadSector, workingReport.length);
        workingReport = sortingReport.slice();
        if (workingReport.length === 0) lastTime = entry.StartTime;
        workingReport.push({ DriveID: entry.DriveID, GBZone: entry.StartGB, Time: entry.StartTime });
        badSector = workingReport.length;
      } else {
        if (!workingReport.some((item) => item.GBZone === entry.StartGB)) {
          workingReport.push({ DriveID: entry.DriveID, GBZone: entry.StartGB, Time: entry.StartTime });
        }
        badSector = workingReport.length;
      }
    } else if (rebuilding && currDisk) {
      currDisk.IgnorenumOfBadSector++;
    }

    if (badSector > maxNumOfBadSectors && driveIsFailed === 0) {
      if (numOfDrvFail === 0) writeTicketHeader();
      numOfDrvFail++;
      state.numOfDrvFailCase++;
      state.analysisResultList.push("", "    " + (diskMap.get(scsiId) ?? ""));

      if (currDisk) {
        currDisk.numOfBadSector = Math.max(maxBadSector, badSector);
        currDisk.Failure = 1;
        recordDiskModel(currDisk.VendorProduct);
        thisTicket.DiskList.push(currDisk);
      }

      const failLine = "           " + formatLogDateTime(entry.StartTime) + " ID:" + scsiId + "     Drive Failure";
      state.logList.push(failLine);
      state.analysisResultList.push(failLine);
      driveIsFailed = 1;
      let drvFailBeforeTmout = -1;
      let drvFailAfterTmoutReason = -1;
      let drvFailBeforeErr = -1;
      const eventTime = entry.StartTime;
      for (const deb of debList) {
        if (drvFailBeforeTmout > 0) break;
        const foundTime = parseLogDateTime(deb);
        if (foundTime && qmsIssueTime.getTime() - foundTime.getTime() <= maxAnalysisMs) {
          const reason = getDrvFailureReason(deb, scsiId);
          if (reason >= 0) {
            if (eventTime.getTime() <= foundTime.getTime()) {
              if (drvFailBeforeTmout < 0) drvFailBeforeTmout = reason;
              state.analysisResultList.push(deb);
              state.logList.push(deb);
              break;
            } else {
              drvFailBeforeTmout = 0;
              if (drvFailAfterTmoutReason < 0) drvFailAfterTmoutReason = reason;
              state.analysisResultList.push(deb);
              state.logList.push(deb);
            }
          }
        }
      }
      for (const drvErr of drvErrMatches) {
        const m = drvErr.match(REGEX.chlId1) || drvErr.match(REGEX.chlId2);
        if (m?.groups?.ID && Number(m.groups.ID) === scsiId) {
          const foundTime = parseLogDateTime(drvErr);
          if (foundTime) {
            if (eventTime.getTime() <= foundTime.getTime()) {
              if (drvFailBeforeErr < 0) drvFailBeforeErr = 1;
              state.analysisResultList.push(drvErr);
              state.logList.push(drvErr);
              break;
            } else {
              if (REGEX.smartError.test(drvErr) && currDisk && currDisk.FailureReason <= 0) {
                currDisk.FailureReason = ERROR_CODES.SmartDetect;
              } else if (REGEX.ioTimeout.test(drvErr) && currDisk && currDisk.FailureReason <= 0) {
                currDisk.FailureReason = ERROR_CODES.IOTimeout;
              }
              drvFailBeforeErr = 0;
              state.analysisResultList.push(drvErr);
              state.logList.push(drvErr);
            }
          }
        }
      }
      if (drvFailBeforeErr >= 0 || drvFailBeforeTmout >= 0) {
        if (drvFailBeforeErr === 0 || drvFailBeforeTmout === 0) {
          state.numOfFailDrvAfterErr++;
          numOfDrvFailAfterErrInThisQMS++;
          // drvFailAfterTmoutReason 為 -1（無 deb timeout 事件）時不可相加，
          // 否則 3 + (-1) = 2 會誤標成 SmartDetect；保持原值（未判定）
          if (currDisk && currDisk.FailureReason <= 0 && drvFailAfterTmoutReason >= 0) {
            currDisk.FailureReason = ERROR_CODES.DrvFailed + drvFailAfterTmoutReason;
          }
        } else {
          state.numOfFailDrvBeforeErr++;
          numOfDrvFailBeforeErrInThisQMS++;
          if (currDisk && currDisk.FailureReason <= 0) {
            currDisk.FailureReason = ERROR_CODES.MediaError;
          }
        }
      }
    }
  }
  // 迴圈結束後處理最後一顆硬碟
  if (badSector <= maxNumOfBadSectors && badSector >= CONFIG.defMinNumOfBadSector && driveIsFailed === 0) {
    currDisk = storageConfig?.DiskList.find((d) => d.ID === scsiId);
    if (currDisk) {
      currDisk.numOfBadSector = Math.max(maxBadSector, badSector);
      const drvEvent = getDriveFailureEvent(currDisk, scsiId, drvErrMatches);
      thisTicket.DiskList.push(currDisk);
      if (drvEvent) {
        if (numOfDrvFail === 0) writeTicketHeader();
        if (currDisk.Failure === 2 && currDisk.FailureReason === -2) doMore = true;
        numOfDrvFail++;
        state.numOfDrvFailCase++;
        numOfDrvFailButNotFound++;
        state.analysisResultList.push("", "    " + (diskMap.get(scsiId) ?? ""), drvEvent);
        state.logList.push(drvEvent);
        recordDiskModel(currDisk.VendorProduct);
      } else {
        numOfAnalysisDrv++;
      }
    }
  } else if (currDisk) {
    currDisk.numOfBadSector = Math.max(maxBadSector, badSector);
  }
  if (numOfDrvFail > 0) {
    const numNeedCheck =
      numOfDrvFail - (numOfDrvFailBeforeErrInThisQMS + numOfDrvFailAfterErrInThisQMS + numOfDrvFailButNotFound);
    state.analysisResultList.push("     number of the failure drives: " + numOfDrvFail);
    state.analysisResultList.push("     number of before error : " + numOfDrvFailBeforeErrInThisQMS);
    state.analysisResultList.push("     number of after error: " + numOfDrvFailAfterErrInThisQMS);
    state.analysisResultList.push("     number of not found: " + numOfDrvFailButNotFound);
    if (numNeedCheck > 0) {
      state.analysisResultList.push("     number of need to check: " + numNeedCheck);
    }
    state.analysisResultList.push("-----------------------------------------------------------------------------------", "");
    thisTicket.numOfFailDrv = numOfDrvFail;
    thisTicket.numOfFailDrvBeforeErr = numOfDrvFailBeforeErrInThisQMS;
    thisTicket.numOfFailDrvAfterErr = numOfDrvFailAfterErrInThisQMS;
    thisTicket.numOfFaidDrvNotFound = numOfDrvFailButNotFound;
    thisTicket.numOfDrvNotFailed = numNeedCheck;
    state.allQMSTicketDB.push(thisTicket);
    state.totalFailButNotFound += numOfDrvFailButNotFound;
    state.logList.push("[成功] " + thisTicket.QMS + " \ " + thisTicket.SN + " -> Ticket已新增");
  } else if (numOfAnalysisDrv > 0) {
    state.analysisQMSTicketDB.push(thisTicket);
    state.totalAnalysisButNotFail += numOfAnalysisDrv;
  }
  return { doMore, supportElapsed };
}