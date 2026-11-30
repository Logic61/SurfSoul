import { parseArgs } from 'node:util'
import { pictureQuery, readCommentPicture } from '../lib/bili-comment-picture.mjs'

const help = 'comment-picture --type <1|11|17> --oid <id> --root <id> --rpid <来信号> --from <source|parent|root> [--index 1]'
const args = process.argv.slice(2)
if (args.length === 1 && ['-h','--help'].includes(args[0])) { console.log(help); process.exit(0) }
let query
try {
  const options = Object.fromEntries(['type','oid','root','rpid','from','index'].map(key => [key,{type:'string'}]))
  query = pictureQuery(parseArgs({args,options}).values)
} catch { /* Invalid command arguments. */ }
if (!query) { console.error(help); process.exit(2) }
const data = await readCommentPicture(query)
console.log(JSON.stringify(data.status === 'downloaded'
  ? {...data, 下一步:'交给 read_image。回复时把可辨画面与别人报告的内容分开。'}
  : data))
if (data.status !== 'downloaded') process.exitCode = 4
