/*! FoldSend graphics adapted from React Bits, Copyright (c) 2026 David Haz.
 * MIT + Commons Clause. See /motion-licenses.txt.
 * The form owns submission, credentials and retries. This view observes the
 * mutation for this conversation only, without delaying the network request. */
import { useEffect, useState } from "react";
import { motion } from "motion/react";
import { useMotionPreference } from "./motion-preference.js";

export type Delivery = { status: "idle" | "pending" | "success" | "error"; submittedAt: number; variables?: { question: string; conversationId: string } | undefined };

const fold = 480;
const flight = 570;
const label = "发送";
const pendingLabel = "正在发送";
const successLabel = "已发送";
const retryLabel = "重试发送";

const ease: [number, number, number, number] = [0.22, 1, 0.36, 1];

const folds = [
  [
    'M4 12 Q2 11 4 10.4 L26 3.8 Q29 3 28 6 L21 28 Q20.4 30 19.3 28 L14 18 Q13.8 17.5 13.2 17.2 Z',
    'M4 11 Q2 10 4 10 L28 9 Q30 9 28 11 L9 23 Q7 24 8 22 L12 16 Q12.5 15 11 14.5 Z',
    'M4 9 Q2 7 5 7.4 L29 11 Q31 11.4 29 13 L9 27 Q7 28 8 26 L11 16 Q11.2 15.4 10.5 15 Z'
  ],
  ['M14 18 L27.5 4.5', 'M12 15 L28 10', 'M11 15.5 L29 12'],
  ['M14 18 L14 18 L14 18', 'M12 15 L9 22 L15 18', 'M11 15.5 L16 22 L17 14.5']
];


export function FoldSend({ delivery, question, conversationId }: { delivery: Delivery; question: string; conversationId: string }) {
  const { reduced: reduce } = useMotionPreference();
  const { status, submittedAt, variables } = delivery;
  const [folded, setFolded] = useState(0);
  const [arrived, setArrived] = useState(0);
  const [reset, setReset] = useState(0);
  const here = variables?.conversationId === conversationId;
  const doneFolding = reduce || folded === submittedAt;
  const delivered = reduce || arrived === submittedAt;
  useEffect(() => {
    if (!here || !submittedAt || reduce) return;
    const timer = window.setTimeout(() => setFolded(submittedAt), fold);
    return () => clearTimeout(timer);
  }, [here, submittedAt, reduce]);
  useEffect(() => {
    if (!here || status !== "success" || !doneFolding || reduce) return;
    const timer = window.setTimeout(() => setArrived(submittedAt), flight);
    return () => clearTimeout(timer);
  }, [here, status, doneFolding, submittedAt, reduce]);
  useEffect(() => {
    if (!here || status !== "success" || !delivered) return;
    const timer = window.setTimeout(() => setReset(submittedAt), 1700);
    return () => clearTimeout(timer);
  }, [here, status, delivered, submittedAt]);

  const stage = !here || !submittedAt || status === "idle" || reset === submittedAt ? "ready"
    : status === "error" ? variables.question === question ? "error" : "ready"
    : status === "success" && question.trim() ? "ready"
    : !doneFolding ? "fold" : status === "pending" ? "wait" : !delivered ? "fly" : "done";
  const done = stage === "done", failed = stage === "error", flying = stage === "fly";
  const pending = stage === "fold" || stage === "wait" || flying;
  const text = done ? successLabel : failed ? retryLabel : pending ? pendingLabel : label;
  const waiting = stage === "wait" && !reduce;
  const height = 36, glyph = 19, width = failed ? 112 : done ? 96 : 83;
  const weight = reduce ? 0 : .32;
  const collapseDelay = pending ? weight * .22 : 0;
  const travel = 54;
  const disabled = question.trim().length < 1 || status === "pending";
  return (
    <motion.button type="submit" className="fold-send" data-stage={stage} aria-label={text}
      disabled={disabled} aria-busy={status === "pending"} initial={false}
      whileTap={disabled || reduce ? {} : { scale: .965 }}
      transition={{ scale: { type: "spring", stiffness: 520, damping: 27 } }}>
      <motion.span aria-hidden="true" className="fold-send__surface" initial={false}
        animate={{ width: pending ? "55%" : "100%", borderRadius: pending ? 22 : 13 }}
        transition={{ duration: weight, ease, delay: collapseDelay }} />
      <span className="fold-send__row" aria-hidden="true">
        <span className="fold-send__tile" style={{ width: glyph, height: glyph }}>
          {failed || done ? (
            <motion.svg
              key="status"
              className="fold-send__paper"
              viewBox="0 0 32 32"
              fill="none"
              stroke={"currentColor"}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2.6"
              initial={reduce ? false : { scale: 0.65, rotate: failed ? -120 : -10, opacity: 0 }}
              animate={{ scale: 1, rotate: 0, opacity: 1 }}
              transition={{ duration: weight, ease }}
            >
              {failed ? (
                <path d="M5 11 A12 12 0 1 1 5 21 M5 4 V12 H13" />
              ) : (
                <motion.path
                  d="M5.5 16 L12.5 23 L26.5 9"
                  initial={reduce ? false : { pathLength: 0 }}
                  animate={{ pathLength: 1 }}
                  transition={{ duration: weight, ease }}
                />
              )}
            </motion.svg>
          ) : (
            <>
              {flying && !reduce && (
                <svg
                  aria-hidden="true"
                  className="fold-send__trail"
                  viewBox="0 0 32 32"
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                >
                  {[0, 1].map(i => (
                    <motion.path
                      key={i}
                      d={i ? 'M2 23 Q45 22 103 -42' : 'M-6 17 Q55 14 148 -114'}
                      initial={{ pathLength: 0, pathOffset: 0, opacity: 0 }}
                      animate={{
                        pathLength: [0, 0.16, 0.28, 0],
                        pathOffset: [0, 0, 0.24, 0.98],
                        opacity: [0, 0.5, 0.36, 0]
                      }}
                      transition={{ duration: flight / 1000, times: [0, 0.4, 0.7, 1], ease: 'easeIn' }}
                      strokeWidth={i ? 1.5 : 2}
                    />
                  ))}
                </svg>
              )}
              <motion.span
                key="plane"
                className="fold-send__plane"
                initial={reduce ? false : { scale: 0.86, opacity: 0 }}
                animate={
                  flying && !reduce
                    ? {
                        x: [0, -6, travel * 0.15, travel * 0.57, travel],
                        y: [0, 2, -height * 0.1, -height * 0.76, -height * 2.2],
                        rotate: [0, 6, -6, -23, -43],
                        rotateX: [0, 23, 4, -24, -55],
                        scale: [1, 0.94, 1.1, 0.94, 0.55],
                        opacity: [1, 1, 1, 0.92, 0]
                      }
                    : waiting
                      ? { y: [0, -2, 0], rotate: [0, -4, 0] }
                      : { scale: 1, opacity: 1, x: 0, y: 0, rotate: 0, rotateX: 0 }
                }
                transition={
                  flying
                    ? { duration: flight / 1000, times: [0, 0.18, 0.46, 0.74, 1], ease: 'easeIn' }
                    : waiting
                      ? { duration: 1.15, ease: 'easeInOut', repeat: Infinity }
                      : { duration: reduce ? 0 : 0.18 }
                }
              >
                <motion.svg
                  className="fold-send__paper"
                  viewBox="0 0 32 32"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.15"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  initial={false}
                  animate={
                    stage === 'fold' && !reduce
                      ? { scale: [1, 0.86, 1], rotate: [0, -16, 0], rotateX: [0, 58, -10, 0], rotateY: [0, 20, 0] }
                      : { scale: 1, rotate: 0, rotateX: 0, rotateY: 0 }
                  }
                  transition={{ duration: reduce ? 0 : fold / 1000, ease: 'easeInOut' }}
                >
                  {folds.map(([start, mid, end], i) => (
                    <motion.path
                      key={i}
                      initial={false}
                      fill="currentColor"
                      fillOpacity={i === 2 ? 0.29 : 0}
                      strokeWidth={i === 2 ? 1.45 : 2.15}
                      animate={{
                        d: stage === 'fold' && !reduce ? [start!, mid!, end!] : pending ? end! : start!,
                        opacity: i === 2 ? (pending ? 0.85 : 0) : 1
                      }}
                      transition={{ duration: stage === 'fold' ? fold / 1000 : 0, ease: 'easeInOut' }}
                    />
                  ))}
                </motion.svg>
              </motion.span>
            </>
          )}
        </span>
        <motion.span
          className="fold-send__label"
          initial={false}
          animate={{
            width: pending ? 0 : 'auto',
            opacity: pending ? 0 : 1,
            x: pending ? -6 : 0,
            filter: pending && !reduce ? 'blur(3px)' : 'blur(0px)'
          }}
          transition={{
            duration: weight,
            ease,
            width: { duration: weight, ease, delay: collapseDelay },
            opacity: { duration: weight * (pending ? 0.22 : 0.58), delay: pending ? 0 : weight * 0.35 }
          }}
        >
          <motion.span
            className="fold-send__text"
            style={{ width: 'max-content', maxWidth: Math.max(0, width - glyph - 24) }}
            key={done || failed ? text : label}
            initial={reduce || pending ? false : { opacity: 0, y: 5 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: weight * 0.8, ease }}
          >
            {done || failed ? text : label}
          </motion.span>
        </motion.span>
      </span>
      <span className="fold-send__sr" role="status">
        {pending ? pendingLabel : done ? successLabel : failed ? '发送失败' : ''}
      </span>
    </motion.button>
  );
}
