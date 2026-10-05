package chat.immunechat.app

/** Readiness belongs to one authenticated peer and one send attempt, never a cached discovery. */
internal class LocalReadyGate {
    private data class Entry(val peer:String,val expires:Long,var acknowledged:Boolean=false)
    private val entries=mutableMapOf<String,Entry>()
    fun begin(id:String,peer:String,expires:Long) { entries[id]=Entry(peer,expires) }
    fun acknowledge(id:String,peer:String,now:Long):Boolean {
        val e=entries[id]?:return false
        if(e.peer!=peer||now>=e.expires)return false
        e.acknowledged=true
        return true
    }
    fun ready(id:String,peer:String,now:Long):Boolean = entries[id]?.let { it.peer==peer&&it.acknowledged&&now<it.expires }?:false
    fun remove(id:String) { entries.remove(id) }
}
