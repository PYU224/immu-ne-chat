package chat.immunechat.app

fun main() {
    fun accept(approved:Boolean=true,now:Long=50,peer:String="a",gid:String="g",size:Int=500,hash:String="a".repeat(64)) =
        LocalOfferPolicy.mayAutoAccept(approved,100,now,"a",peer,"g",gid,500,size,"a".repeat(64),hash)
    check(accept())
    check(!accept(approved=false))
    check(!accept(now=100))
    check(!accept(peer="b"))
    check(!accept(gid="other"))
    check(!accept(size=501))
    check(!accept(hash="b".repeat(64)))
    check(!accept(size=0))
    println("PASS consent: no automatic file approval, expiry, peer/id/size/hash binding")
}
